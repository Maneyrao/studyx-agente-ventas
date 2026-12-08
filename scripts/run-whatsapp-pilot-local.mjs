// Uses a fresh synthetic environment; never loads an application .env file.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, createWriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import postgres from 'postgres';
import { inspectPilotDatabaseEndpoint,isolatedDockerPostgres,pilotDatabaseIdentityMatches } from './lib/local-pilot-database.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const mode = process.argv[2];
if (!['--tests', '--next'].includes(mode) || process.argv.length !== 3) throw new Error('Use node scripts/run-whatsapp-pilot-local.mjs --tests|--next');
for (const name of ['.env', '.env.local', '.env.production', '.env.production.local', '.env.test', '.env.test.local']) {
  if (existsSync(path.join(root, name))) throw new Error('PILOT_REMOVE_LIVE_ENV_FROM_CHECKOUT');
}
const endpointProof=inspectPilotDatabaseEndpoint(process.env.TEST_DATABASE_URL);
assert(endpointProof,'PILOT_DISPOSABLE_DATABASE_REQUIRED');
const database=new URL(endpointProof.url);
const marker=process.env.STUDYX_PILOT_DATABASE_MARKER ?? readFileSync(path.join(root,'.local-evidence/meta-test-pg',`database-marker-${endpointProof.databaseName}`),'utf8').trim();
let dockerIsolated=false;
if (process.env.STUDYX_PILOT_DOCKER_CONTAINER) {
  const inspect=(args)=>{const r=spawnSync('docker',args,{encoding:'utf8'});assert(r.status===0,'PILOT_DOCKER_INSPECTION_REQUIRED');return JSON.parse(r.stdout);};
  const [container]=inspect(['inspect',process.env.STUDYX_PILOT_DOCKER_CONTAINER]);
  const networks=Object.keys(container.NetworkSettings?.Networks??{}).flatMap(name=>inspect(['network','inspect',name]));
  dockerIsolated=isolatedDockerPostgres(container,networks,database.port);
  assert(dockerIsolated,'PILOT_DOCKER_NETWORK_NOT_ISOLATED');
}
const db = postgres(database.href, { max: 1, connect_timeout: 3 });
const evidence = mkdtempSync(path.join(tmpdir(), 'studyx-pilot-local-'));
const preload = path.join(root, 'scripts/lib/whatsapp-pilot-local-preload.cjs');
const childEnv = { PATH: process.env.PATH, HOME: process.env.HOME, TZ: 'UTC', NEXT_TELEMETRY_DISABLED: '1',
  NODE_OPTIONS: `--require=${JSON.stringify(preload)}`, TEST_DATABASE_URL: database.href, DATABASE_URL: database.href };
let child;
try {
  const [identity] = await db`SELECT current_database() AS name,current_user AS role,host(inet_server_addr()) AS host,marker::text,synthetic_credentials
    FROM meta_test_setup.identity WHERE database_name=current_database()`;
  assert(pilotDatabaseIdentityMatches(endpointProof,identity,marker,dockerIsolated),'PILOT_DATABASE_IDENTITY_MISMATCH');
  await db`SELECT studyx_private.whatsapp_pilot_conversation_allowed(NULL,NULL,NULL,'{}'::jsonb,'turn')`;
  if (mode === '--tests') {
    for (const name of ['whatsapp-pilot-http.test.ts', 'whatsapp-pilot-isolation.test.ts']) {
      assert(existsSync(path.join(root, 'tests/integration', name)), 'PILOT_INTEGRATED_TEST_FILES_REQUIRED');
    }
    child = spawn(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.integration.config.mts',
      'tests/integration/whatsapp-pilot-http.test.ts', 'tests/integration/whatsapp-pilot-isolation.test.ts'], { cwd: root, env: childEnv, stdio: 'inherit' });
    process.exitCode = await new Promise(resolve => { child.once('error', () => resolve(1)); child.once('exit', code => resolve(code ?? 1)); });
  } else {
    assert(existsSync(path.join(root, '.next/BUILD_ID')), 'PILOT_BUILD_NEXT_FIRST');
    const slug = `next-pilot-${randomUUID()}`, waba = String(randomInt(100000, 999999)), number = String(randomInt(100000, 999999));
    const sender = `1514${randomInt(10000000, 99999999)}`;
    const [workspace] = await db`INSERT INTO workspaces(slug,display_name,environment,metadata)
      VALUES(${slug},'Synthetic Next pilot','staging',${db.json({ payment_options: [{ code: 'monthly_12', currency: 'USD',
        total_amount: '360.00', installments: 12, installment_amount: '30.00', payment_link: 'https://example.test/12' }] })}) RETURNING id`;
    await db`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency,billing_interval,delivery,metadata)
      VALUES(${workspace.id}::uuid,'ingles_1','Inglés 1','course','active','Inglés inicial','fixed',360,'USD','custom',
        ${db.json({ classes: 16, modality: 'online' })},${db.json({ academy: 'Idiomas' })})`;
    await db`SELECT * FROM studyx_private.whatsapp_route_create(${workspace.id}::uuid,${waba},${number},'meta')`;
    const transportLog = path.join(evidence, 'transports.jsonl');
    Object.assign(childEnv, {
      BUSINESS_WORKSPACE_SLUG: slug, STUDYX_WHATSAPP_CAPTURE_ENABLED: 'true', STUDYX_WHATSAPP_DIRECT_ENABLED: 'true',
      WHATSAPP_CLOUD_APP_SECRET: 'synthetic-next-secret', WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN: 'synthetic-next-verify',
      WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID: waba, WHATSAPP_CLOUD_PHONE_NUMBER_ID: number,
      WHATSAPP_CLOUD_ACCESS_TOKEN: 'synthetic-token', WHATSAPP_CLOUD_GRAPH_API_VERSION: 'v26.0',
      DEEPSEEK_API_KEY: 'synthetic', ORCHESTRATOR_API_KEY: 'synthetic', ORCHESTRATOR_KEY_ID: 'synthetic',
      STUDYX_SIGNING_SECRET: 'synthetic', CRON_SECRET: 'synthetic', AGENT_A_BRAIN_V1_ENABLED: 'true',
      AGENT_A_BRAIN_V1_SHADOW: 'false', AGENT_A_PLANNERLESS_V2: 'true', AGENT_A_ADVISOR_NAME: 'Emma',
      PAYMENT_LINK_12M: 'https://example.test/12', PAYMENT_LINK_6M: 'https://example.test/6', PAYMENT_LINK_CONTADO: 'https://example.test/1',
      STUDYX_PILOT_SIMULATOR: 'synthetic-only', STUDYX_PILOT_SYNTHETIC_SENDER: sender, STUDYX_PILOT_SIMULATOR_LOG: transportLog,
      STUDYX_WHATSAPP_PILOT_SCOPE_JSON: JSON.stringify({ workspaceId: workspace.id, wabaId: waba, phoneNumberId: number,
        participantPhoneE164: `+${sender}`, allowedEffects: ['turn', 'message', 'media'] }),
    });
    // Bind only loopback. A busy port fails startup; no existing server is reused.
    const port = randomInt(18000, 24000), endpoint = `http://127.0.0.1:${port}/api/webhooks/whatsapp`;
    const output = createWriteStream(path.join(evidence, 'next.log'), { mode: 0o600 });
    child = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)], { cwd: root, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(output); child.stderr.pipe(output);
    for (let n = 0; ; n++) {
      if (child.exitCode !== null || n === 100) throw new Error('PILOT_NEXT_START_FAILED');
      try { if ((await fetch(endpoint)).status === 403) break; } catch { /* startup */ }
      await sleep(100);
    }
    const challenge = await fetch(endpoint + '?hub.mode=subscribe&hub.challenge=000123&hub.verify_token=synthetic-next-verify');
    assert.equal(challenge.status, 200); assert.equal(await challenge.text(), '000123');
    const id = `wamid.next.in.${randomUUID()}`;
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: waba, changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { phone_number_id: number }, messages: [{ id, from: sender,
        timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'Hola' } }],
    } }] }] });
    const post = () => fetch(endpoint, { method: 'POST', body: raw, headers: { 'x-hub-signature-256':
      'sha256=' + createHmac('sha256', childEnv.WHATSAPP_CLOUD_APP_SECRET).update(raw).digest('hex') } });
    const started = performance.now();
    assert.equal((await post()).status, 200);
    const captureMs = Math.round(performance.now() - started);
    assert.equal((await db`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id=${id}`).length, 1);
    const events = () => existsSync(transportLog) ? readFileSync(transportLog, 'utf8').trim().split('\n').filter(Boolean).map(x => JSON.parse(x)) : [];
    for (let n = 0; !events().some(x => x.kind === 'message'); n++) { assert(n < 300, 'PILOT_NEXT_REPLY_TIMEOUT'); await sleep(100); }
    const replyMs = Math.round(performance.now() - started);
    assert.equal((await post()).status, 200);
    await sleep(1000);
    const records = events();
    assert.equal(records.filter(x => x.kind === 'model').length, 1);
    assert.equal(records.filter(x => x.kind === 'message').length, 1);
    assert.equal(records.filter(x => x.kind === 'blocked').length, 0);
    const materialOutput = createWriteStream(path.join(evidence, 'materials.log'), { mode: 0o600 });
    const materialCheck = spawn(process.execPath, ['--import', 'tsx', 'scripts/verify-course-material-urls.mts',
      `http://127.0.0.1:${port}`], { cwd: root, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    materialCheck.stdout.pipe(materialOutput); materialCheck.stderr.pipe(materialOutput);
    const materialExit = await new Promise(resolve => {
      materialCheck.once('error', () => resolve(1)); materialCheck.once('exit', code => resolve(code ?? 1));
    });
    assert.equal(materialExit, 0, 'PILOT_PUBLIC_MATERIAL_ROUTES_FAILED');
    console.log(JSON.stringify({ event: 'pilot.next.local_milestone', capture_ms: captureMs, reply_ms: replyMs,
      logical_replies: 1, model_requests_intercepted: 1, after_runtime: 'real-next-start', material_check_exit: materialExit, evidence }));
  }
} finally {
  if (child && child.exitCode === null) { child.kill('SIGTERM'); await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(5000)]); if (child.exitCode === null) child.kill('SIGKILL'); }
  await db.end({ timeout: 3 });
}
