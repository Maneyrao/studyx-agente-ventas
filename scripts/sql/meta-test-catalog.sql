-- Clone only local, seeded reference data. Never copy customers or credentials.
BEGIN;
DO $$ BEGIN
  IF current_database() <> 'studyx_whatsapp_preview' THEN RAISE EXCEPTION 'META_TEST_DB_REQUIRED'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.offerings o JOIN public.workspaces w ON w.id=o.workspace_id
                 WHERE w.slug='studyx' AND o.status='active') THEN RAISE EXCEPTION 'LOCAL_STUDYX_CATALOG_REQUIRED'; END IF;
  IF EXISTS (SELECT 1 FROM public.workspaces WHERE slug='studyx-meta-test' AND environment <> 'staging') THEN
    RAISE EXCEPTION 'META_TEST_WORKSPACE_CONFLICT'; END IF;
END $$;
INSERT INTO public.workspaces (slug,display_name,environment,status,default_locale,timezone,metadata)
SELECT 'studyx-meta-test',display_name,'staging','active',default_locale,timezone,
  jsonb_build_object('payment_options',COALESCE((SELECT jsonb_agg(item || jsonb_build_object('payment_link','https://example.invalid/no-checkout'))
    FROM jsonb_array_elements(w.metadata->'payment_options') item),'[]'::jsonb))
FROM public.workspaces w WHERE slug='studyx' ON CONFLICT (slug) DO NOTHING;
INSERT INTO public.offerings (workspace_id,code,display_name,offering_type,status,description,value_proposition,price_type,
  price_amount,currency,billing_interval,audience,delivery,guardrails,metadata)
SELECT t.id,o.code,o.display_name,o.offering_type,o.status,o.description,o.value_proposition,o.price_type,
  o.price_amount,o.currency,o.billing_interval,o.audience,o.delivery,o.guardrails,o.metadata
FROM public.offerings o JOIN public.workspaces w ON w.id=o.workspace_id CROSS JOIN public.workspaces t
WHERE w.slug='studyx' AND t.slug='studyx-meta-test' ON CONFLICT (workspace_id,code) DO NOTHING;
INSERT INTO public.knowledge_sources (workspace_id,source_type,title,content,status,version,metadata)
SELECT t.id,k.source_type,k.title,k.content,k.status,k.version,k.metadata
FROM public.knowledge_sources k JOIN public.workspaces w ON w.id=k.workspace_id CROSS JOIN public.workspaces t
WHERE w.slug='studyx' AND t.slug='studyx-meta-test' ON CONFLICT (workspace_id,title,version) DO NOTHING;
COMMIT;
