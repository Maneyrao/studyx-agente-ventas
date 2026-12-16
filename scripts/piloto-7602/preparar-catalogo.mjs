// Offline generator. Writes only to a new private file and never opens a DB or network connection.
import { readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const [catalogPath, plansPath, output] = process.argv.slice(2);
assert(catalogPath && plansPath && output, 'Uso: node preparar-catalogo.mjs catalogo.json planes.json destino.sql');
const read = path => JSON.parse(readFileSync(path,'utf8'));
const data = read(catalogPath);
const env = read(plansPath);
const names = ['workspaces','offerings','knowledge_sources','knowledge_documents','knowledge_chunks'];
assert.deepEqual(Object.keys(data).sort(), [...names].sort());
const [workspace] = data.workspaces;
assert(data.workspaces.length === 1 && workspace.slug === 'studyx' && workspace.environment === 'staging'
  && workspace.status === 'active' && /^[\da-f-]{36}$/.test(workspace.id));
assert(data.offerings.length > 0 && env.PAYMENT_LINK_ENVIRONMENT === 'test');
assert.deepEqual(Object.keys(workspace.metadata), ['payment_options']);
const plans = workspace.metadata.payment_options;
assert.deepEqual(plans.map(p=>p.code).sort(), ['monthly_12','monthly_6','one_time']);
for (const plan of plans) {
  const [key,count] = {monthly_12:['12M',12], monthly_6:['6M',6], one_time:['CONTADO',1]}[plan.code];
  assert(plan.currency === 'USD' && +plan.total_amount === 360 && +plan.installments === count && +plan.installment_amount === 360/count);
  const link = env['PAYMENT_LINK_SANDBOX_'+key];
  assert(/^https:\/\/buy\.stripe\.com\/test_[a-zA-Z0-9]+$/.test(link));
  plan.payment_link = link;
}
assert.equal(new Set(plans.map(p=>p.payment_link)).size,3);
const documents = new Set(data.knowledge_documents.map(d=>d.id));
for (const name of names.slice(1)) {
  assert(data[name].length && data[name].every(row=>name === 'knowledge_chunks' ? documents.has(row.document_id) : row.workspace_id === workspace.id));
}
const statements = [String.raw`\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL standard_conforming_strings=on;
DO $guard$
BEGIN
  IF current_database() = 'postgres' AND current_setting('studyx.allow_empty_pilot',true) IS DISTINCT FROM '7602' THEN
    RAISE EXCEPTION 'PILOT_REQUIRES_EXPLICIT_EMPTY_TARGET';
  END IF;
  IF EXISTS(SELECT FROM public.workspaces) OR EXISTS(SELECT FROM public.contacts)
    OR EXISTS(SELECT FROM public.conversations) OR EXISTS(SELECT FROM public.payments)
    OR EXISTS(SELECT FROM studyx_private.whatsapp_routes) OR EXISTS(SELECT FROM studyx_private.whatsapp_webhook_inbox)
    THEN RAISE EXCEPTION 'PILOT_TARGET_NOT_EMPTY'; END IF;
  IF to_regprocedure('public.claim_inbound_batch_v2(uuid,text,integer)') IS NULL OR
     to_regclass('studyx_private.turn_attempt_diagnostics') IS NULL OR
     to_regprocedure('studyx_private.whatsapp_inbox_settle_result_v2(uuid,uuid,boolean,integer,boolean,uuid,text,text)') IS NULL
    THEN RAISE EXCEPTION 'PILOT_SCHEMA_INCOMPLETE'; END IF;
  IF has_function_privilege('anon','public.claim_inbound_batch_v2(uuid,text,integer)','execute')
    OR has_function_privilege('authenticated','public.claim_inbound_batch_v2(uuid,text,integer)','execute')
    THEN RAISE EXCEPTION 'PILOT_SCHEMA_PERMISSIONS'; END IF;
END $guard$;`];
for (const name of names) {
  const cols=Object.keys(data[name][0]);
  assert(cols.every(k=>/^[a-z_]+$/.test(k)));
  const list=cols.map(k=>'"'+k+'"').join(',');
  const encoded=Buffer.from(JSON.stringify(data[name])).toString('base64');
  statements.push(`INSERT INTO public.${name} (${list}) SELECT ${list} FROM jsonb_populate_recordset(NULL::public.${name}, convert_from(decode('${encoded}','base64'),'UTF8')::jsonb);`);
}
statements.push(`SELECT revision FROM studyx_private.whatsapp_route_create('${workspace.id}'::uuid,'1587924856341647','1313661885166209','meta');
DO $verify$
BEGIN
  IF NOT EXISTS (SELECT FROM studyx_private.whatsapp_routes WHERE workspace_id='${workspace.id}' AND waba_id='1587924856341647' AND phone_number_id='1313661885166209' AND revision=1 AND owner='meta')
    OR (SELECT count(*) FROM public.offerings) <> ${data.offerings.length}
    OR EXISTS(SELECT FROM public.contacts) OR EXISTS(SELECT FROM public.payments)
    THEN RAISE EXCEPTION 'PILOT_INITIALIZATION_CHECK_FAILED'; END IF;
END $verify$;
COMMIT;`);
writeFileSync(output,statements.join('\n')+'\n',{mode:0o600,flag:'wx'});
console.log(JSON.stringify({offerings:data.offerings.length,plans:plans.length,contacts:0,payments:0}));
