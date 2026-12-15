-- Add the typed Zelle action while preserving every existing decision constraint.
DO $$
DECLARE previous_check text;
BEGIN
  SELECT substring(pg_get_constraintdef(oid) from 7) INTO STRICT previous_check
    FROM pg_constraint WHERE conrelid='public.agent_decisions'::regclass
      AND conname='agent_decisions_business_action_check';
  ALTER TABLE public.agent_decisions DROP CONSTRAINT agent_decisions_business_action_check;
  EXECUTE format($check$
    ALTER TABLE public.agent_decisions ADD CONSTRAINT agent_decisions_business_action_check CHECK (
      (%s) OR COALESCE(schema_version=4 AND jsonb_typeof(business_action)='object'
        AND business_action->>'type'='send_zelle_instructions'
        AND business_action - ARRAY['type','offering_sku','plan_code','promotion_code','channel_selection']::text[]='{}'::jsonb
        AND business_action->>'plan_code'='one_time'
        AND jsonb_typeof(business_action->'offering_sku')='string'
        AND business_action->>'offering_sku' ~ '^[a-z0-9][a-z0-9_-]{0,127}$'
        AND (NOT business_action ? 'promotion_code' OR business_action->>'promotion_code' ~ '^[a-z0-9][a-z0-9_-]{0,63}$')
        AND jsonb_typeof(business_action->'channel_selection')='object'
        AND (business_action->'channel_selection') - ARRAY['source_message_id','source_quote']::text[]='{}'::jsonb
        AND business_action#>>'{channel_selection,source_message_id}' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        AND jsonb_typeof(business_action#>'{channel_selection,source_quote}')='string'
        AND length(btrim(business_action#>>'{channel_selection,source_quote}')) BETWEEN 1 AND 2048, false)
    )
  $check$,previous_check);
END $$;
