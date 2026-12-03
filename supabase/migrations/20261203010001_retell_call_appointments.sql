-- Older free-form follow-up records are audit only, never executable.
ALTER TABLE public.retell_followup_requests
  ADD COLUMN appointment_revision integer NOT NULL DEFAULT 0 CHECK (appointment_revision >= 0),
  ADD COLUMN appointment_state text NOT NULL DEFAULT 'legacy'
    CHECK (appointment_state IN ('legacy','planned','reminded','reserved','expired','blocked','cancelled')),
  ADD COLUMN reminder_lease_until timestamptz,
  ADD COLUMN reminder_text text,
  ADD COLUMN reminder_uses_template boolean,
  ADD COLUMN reminder_delivery_id uuid REFERENCES public.outbound_deliveries(id) ON DELETE SET NULL,
  ADD COLUMN appointment_reason text,
  ADD CONSTRAINT retell_call_appointment_shape CHECK (
    (appointment_revision = 0 AND appointment_state = 'legacy')
    OR (appointment_revision > 0 AND channel = 'llamada' AND scheduled_at IS NOT NULL AND NOT needs_resolution)
  );

CREATE INDEX retell_call_appointments_due_idx
  ON public.retell_followup_requests (scheduled_at, id) WHERE appointment_state = 'planned';
