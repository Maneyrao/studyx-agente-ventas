import {
  type ContactIntakeFieldV1,
  type ContactIntakeV1,
} from '@/features/conversation/domain/conversation-planner';

export type CallIntakeRequirementReasonV1 =
  | 'missing'
  | 'written_whatsapp_confirmation_required';

export interface CallIntakeRequirementV1 {
  readonly field: ContactIntakeFieldV1;
  readonly reason: CallIntakeRequirementReasonV1;
}

/** Payment/enrolment needs the email the customer WROTE in WhatsApp. */
export type PaymentContactRequirementReasonV1 =
  | 'missing'
  | 'written_whatsapp_email_required';

export interface PaymentContactRequirementV1 {
  readonly field: 'nombre' | 'apellido' | 'correo';
  readonly reason: PaymentContactRequirementReasonV1;
}

export interface CallIntakeEvidenceV1 {
  readonly direction: 'inbound' | 'outbound';
  readonly message_type: string | null;
  readonly channel: string;
}

export interface CallIntakeReadinessV1 {
  readonly status: 'ready' | 'needs_input' | 'unknown';
  readonly intake: ContactIntakeV1;
  /** Call readiness: only the first name is needed (the phone is the WhatsApp one). */
  readonly requirements: readonly CallIntakeRequirementV1[];
  /** Payment-link readiness (A4); absent when the loader could not evaluate it. */
  readonly payment_requirements?: readonly PaymentContactRequirementV1[];
}

export function callIntakeRejectionReasonV1(
  readiness: CallIntakeReadinessV1,
): 'CALL_INTAKE_UNKNOWN' | 'CALL_INTAKE_INCOMPLETE'
  | 'CALL_EMAIL_WHATSAPP_CONFIRMATION_REQUIRED' | null {
  if (readiness.status === 'unknown') return 'CALL_INTAKE_UNKNOWN';
  if (readiness.status === 'ready') return null;
  if (readiness.requirements.some(({ reason }) => (
    reason === 'written_whatsapp_confirmation_required'
  ))) return 'CALL_EMAIL_WHATSAPP_CONFIRMATION_REQUIRED';
  return 'CALL_INTAKE_INCOMPLETE';
}

export function unknownCallIntakeReadinessV1(intake: ContactIntakeV1): CallIntakeReadinessV1 {
  return { status: 'unknown', intake, requirements: [] };
}

export function isWrittenWhatsappEmailEvidenceV1(evidence: CallIntakeEvidenceV1 | null): boolean {
  return evidence?.direction === 'inbound'
    && (evidence.message_type ?? 'text') === 'text'
    && evidence.channel === 'whatsapp';
}

export function evaluatePaymentContactRequirementsV1(input: {
  readonly intake: ContactIntakeV1;
  readonly email_evidence: CallIntakeEvidenceV1 | null;
}): PaymentContactRequirementV1[] {
  const requirements: PaymentContactRequirementV1[] = [];
  for (const field of ['nombre', 'apellido'] as const) {
    if (!(input.intake[field]?.trim())) requirements.push({ field, reason: 'missing' });
  }
  if (!(input.intake.correo?.trim())) requirements.push({ field: 'correo', reason: 'missing' });
  else if (!isWrittenWhatsappEmailEvidenceV1(input.email_evidence)) {
    requirements.push({ field: 'correo', reason: 'written_whatsapp_email_required' });
  }
  return requirements;
}

/** Fields the payment link still lacks, for the legacy `intake_missing` list. */
export function paymentMissingFieldsV1(
  intake: ContactIntakeV1,
  requirements: readonly PaymentContactRequirementV1[] | undefined,
): ContactIntakeFieldV1[] {
  const missing = (['nombre', 'apellido', 'correo', 'telefono'] as const)
    .filter((field) => !(intake[field] ?? '').trim());
  for (const { field } of requirements ?? []) {
    if (!missing.includes(field)) missing.push(field);
  }
  return missing;
}

export function evaluateCallIntakeReadinessV1(input: {
  readonly intake: ContactIntakeV1;
  readonly email_evidence?: CallIntakeEvidenceV1 | null;
}): CallIntakeReadinessV1 {
  // Owner 2026-12-15: before a call only the first name is required. The call
  // number is the verified WhatsApp sender (resolved by the loader); request-call
  // still rejects a missing or invalid one with CALL_PHONE_INVALID. Surname and
  // email belong to the enrolment (payment) requirements.
  const requirements: CallIntakeRequirementV1[] = [];
  if (!(input.intake.nombre?.trim())) requirements.push({ field: 'nombre', reason: 'missing' });
  return {
    status: requirements.length === 0 ? 'ready' : 'needs_input',
    intake: input.intake,
    requirements,
    payment_requirements: evaluatePaymentContactRequirementsV1({
      intake: input.intake,
      email_evidence: input.email_evidence ?? null,
    }),
  };
}

/**
 * The intake the payment-link gates evaluate: a stored email the customer never
 * wrote in this WhatsApp chat counts as missing (owner 2026-12-15). Everything
 * else is untouched, so the policy, the planner and the integrity check keep
 * reading one `ContactIntakeV1`.
 */
export function paymentGateIntakeV1<T extends ContactIntakeV1 | undefined>(
  intake: T,
  requirements: readonly PaymentContactRequirementV1[] | undefined,
): T {
  if (!intake) return intake;
  const emailUnproven = (requirements ?? []).some(({ field, reason }) => (
    field === 'correo' && reason === 'written_whatsapp_email_required'
  ));
  return (emailUnproven ? { ...intake, correo: null } : intake) as T;
}
