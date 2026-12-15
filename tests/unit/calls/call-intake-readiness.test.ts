import { describe, expect, it } from 'vitest';
import {
  evaluateCallIntakeReadinessV1,
  evaluatePaymentContactRequirementsV1,
  callIntakeRejectionReasonV1,
  paymentGateIntakeV1,
  paymentMissingFieldsV1,
  type CallIntakeEvidenceV1,
} from '@/features/calls/domain/call-intake-readiness';

const completeIntake = {
  nombre: 'Gabriel',
  apellido: 'Vásquez',
  correo: 'gabriel@example.com',
  telefono: '+13473566170',
};

function writtenWhatsappEmail(): CallIntakeEvidenceV1 {
  return { direction: 'inbound', message_type: 'text', channel: 'whatsapp', ingested: true };
}

describe('evaluateCallIntakeReadinessV1 (owner 2026-12-15: a call needs only the first name)', () => {
  it('is ready with only the first name: no surname, email or phone is requested', () => {
    const intake = { nombre: 'Gabriel', apellido: null, correo: null, telefono: null };
    expect(evaluateCallIntakeReadinessV1({ intake, email_evidence: null })).toMatchObject({
      status: 'ready',
      requirements: [],
    });
  });

  it('asks only for the first name when it is missing', () => {
    const result = evaluateCallIntakeReadinessV1({
      intake: { ...completeIntake, nombre: ' ', apellido: null, correo: null },
      email_evidence: null,
    });
    expect(result.status).toBe('needs_input');
    expect(result.requirements).toEqual([{ field: 'nombre', reason: 'missing' }]);
  });

  it('never needs written email proof to call', () => {
    expect(evaluateCallIntakeReadinessV1({ intake: completeIntake, email_evidence: null }))
      .toMatchObject({ status: 'ready', requirements: [] });
  });

  it('maps durable readiness to explicit final-reservation rejection codes', () => {
    expect(callIntakeRejectionReasonV1({
      status: 'needs_input',
      intake: { ...completeIntake, nombre: null },
      requirements: [{ field: 'nombre', reason: 'missing' }],
    })).toBe('CALL_INTAKE_INCOMPLETE');
    expect(callIntakeRejectionReasonV1({
      status: 'unknown', intake: completeIntake, requirements: [],
    })).toBe('CALL_INTAKE_UNKNOWN');
    expect(callIntakeRejectionReasonV1({
      status: 'ready', intake: completeIntake, requirements: [],
    })).toBeNull();
  });
});

describe('evaluatePaymentContactRequirementsV1 (A4: the link needs an email written in WhatsApp)', () => {
  it('requires nombre, apellido and correo, never the phone', () => {
    expect(evaluatePaymentContactRequirementsV1({
      intake: { nombre: null, apellido: null, correo: null, telefono: null },
      email_evidence: null,
    })).toEqual([
      { field: 'nombre', reason: 'missing' },
      { field: 'apellido', reason: 'missing' },
      { field: 'correo', reason: 'missing' },
    ]);
  });

  it('distinguishes a stored email nobody wrote in WhatsApp from a missing email', () => {
    expect(evaluatePaymentContactRequirementsV1({ intake: completeIntake, email_evidence: null }))
      .toEqual([{ field: 'correo', reason: 'written_whatsapp_email_required' }]);
  });

  it.each([
    { direction: 'inbound', message_type: 'audio', channel: 'whatsapp' },
    { direction: 'inbound', message_type: 'text', channel: 'telegram' },
    { direction: 'outbound', message_type: 'text', channel: 'whatsapp' },
  ] as const)('does not accept $message_type from $channel as written WhatsApp proof', (email_evidence) => {
    expect(evaluatePaymentContactRequirementsV1({ intake: completeIntake, email_evidence }))
      .toEqual([{ field: 'correo', reason: 'written_whatsapp_email_required' }]);
  });

  it('rejects absent or failed provider ingestion proof', () => {
    for (const ingested of [undefined, false]) {
      expect(evaluatePaymentContactRequirementsV1({ intake: completeIntake,
        email_evidence: { direction: 'inbound', message_type: 'text', channel: 'whatsapp', ingested },
      })).toEqual([{ field: 'correo', reason: 'written_whatsapp_email_required' }]);
    }
  });

  it('blocks every pending correction while preserving call readiness', () => {
    const result = evaluateCallIntakeReadinessV1({ intake: completeIntake,
      email_evidence: writtenWhatsappEmail(), pending_fields: ['nombre', 'apellido', 'correo', 'telefono'] });
    expect(result.status).toBe('ready');
    expect(result.payment_requirements).toHaveLength(4);
    expect(paymentGateIntakeV1(completeIntake, result.payment_requirements))
      .toEqual({ nombre: null, apellido: null, correo: null, telefono: null });
  });

  it('treats a message without message_type metadata as text', () => {
    expect(evaluatePaymentContactRequirementsV1({
      intake: completeIntake,
      email_evidence: { direction: 'inbound', message_type: null, channel: 'whatsapp', ingested: true },
    })).toEqual([]);
  });

  it('is satisfied by inbound WhatsApp text evidence for the stored email', () => {
    expect(evaluatePaymentContactRequirementsV1({
      intake: completeIntake,
      email_evidence: writtenWhatsappEmail(),
    })).toEqual([]);
  });

  it('is exposed next to the call readiness and gates the payment intake only', () => {
    const readiness = evaluateCallIntakeReadinessV1({ intake: completeIntake, email_evidence: null });
    expect(readiness.status).toBe('ready');
    expect(readiness.payment_requirements).toEqual([{ field: 'correo', reason: 'written_whatsapp_email_required' }]);
    expect(paymentGateIntakeV1(completeIntake, readiness.payment_requirements))
      .toEqual({ ...completeIntake, correo: null });
    expect(paymentMissingFieldsV1(completeIntake, readiness.payment_requirements)).toEqual(['correo']);
    expect(paymentGateIntakeV1(completeIntake, [])).toBe(completeIntake);
  });
});
