import { processInboundMessage, type InboundEnvelope } from '@/lib/services/ingestion.service';
import type postgres from 'postgres';
import { seedWrittenCallIntakeV1 } from './call-intake-fixtures';

/** A synthetic customer writes the already-selected identity through WhatsApp ingestion. */
export async function seedWrittenPaymentIdentityV1(contactId: string, db: postgres.Sql) {
  const [contact] = await db<Array<{ phone: string; name: string | null; email: string | null }>>`
    SELECT phone,name,email FROM contacts WHERE id=${contactId}::uuid`;
  if (!contact?.email || !contact.name?.trim()) throw new Error('PAYMENT_IDENTITY_FIXTURE_INCOMPLETE');
  const [nombre, ...surname] = contact.name.trim().split(/\s+/u);
  const evidence = await seedWrittenCallIntakeV1({ phone:contact.phone, nombre, apellido:surname.join(' ') || 'Prueba',
    correo:contact.email, integration_id:'vitest-written-payment-evidence', keep_existing_conversation:true }, db);
  if (evidence.contact.id !== contactId) throw new Error('PAYMENT_IDENTITY_FIXTURE_CONTACT_MISMATCH');
  return evidence;
}

/** Write prerequisites BEFORE the conversation whose checkout a test exercises. */
export async function ingestPaymentFixtureV1(input: InboundEnvelope, db: postgres.Sql) {
  const [existing] = await db<Array<{ id:string }>>`SELECT id FROM contacts WHERE phone=${input.phone_e164 ?? ''}`;
  if (!existing && input.phone_e164) {
    await seedWrittenCallIntakeV1({ phone:input.phone_e164, nombre:'Ariana',apellido:'Paz',
      correo:'ariana.paz@example.test',integration_id:'vitest-prior-payment-identity' }, db);
  }
  return processInboundMessage(input);
}
