import { createHmac, randomUUID, randomInt } from 'node:crypto';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { createMetaTestHttp } from '../../scripts/lib/meta-test-http';
import * as webhook from '../../src/app/api/webhooks/whatsapp/route';
import { ingestMetaTestTick, respondMetaTestTick } from '../../scripts/lib/meta-test-queue';
import { ingestMetaTestCapture } from '../../src/lib/services/ingestion.service';
import { prepareMetaTestTurn } from '../../scripts/lib/prepare-meta-test-turn';
import { WhatsAppCloudChannel } from '../../src/features/messaging/adapters/whatsapp-cloud.channel';
import {
  reconcileMetaTestStatuses,
  sendMetaTestPart,
} from '../../src/features/messaging/adapters/meta-test-delivery';

describe.skipIf(!process.env.TEST_DATABASE_URL?.endsWith('/studyx_whatsapp_preview'))(
  'private WhatsApp test number over HTTP',
  () => {
    const db = openLocalTestDatabase,
      server = createMetaTestHttp(webhook);
    afterAll(() => {
      server.close();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });
    it('answers two text turns on one chat, survives duplicate inputs and records an actual read receipt', async () => {
      const sql = db();
      const slug = 'meta-test-' + randomUUID(),
        phone = '+1202555' + randomInt(1000, 10000);
      const id = '91002',
        waba = '91001',
        secret = 'synthetic-app-secret';
      for (const [k, v] of Object.entries({
        BUSINESS_WORKSPACE_SLUG: slug,
        STUDYX_WHATSAPP_CAPTURE_ENABLED: 'true',
        WHATSAPP_CLOUD_APP_SECRET: secret,
        WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN: 'test',
        WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID: waba,
        WHATSAPP_CLOUD_PHONE_NUMBER_ID: id,
        STUDYX_META_TEST_RECIPIENTS: phone,
        AGENT_A_ADVISOR_NAME: 'Emma',
        AGENT_A_BRAIN_V1_ENABLED: 'true',
        AGENT_A_BRAIN_V1_SHADOW: 'false',
        ORCHESTRATOR_API_KEY: 'fixture',
        ORCHESTRATOR_KEY_ID: 'fixture',
        STUDYX_SIGNING_SECRET: 'fixture',
        CRON_SECRET: 'fixture',
        PAYMENT_LINK_12M: 'https://example.invalid/never',
        PAYMENT_LINK_6M: 'https://example.invalid/never',
        PAYMENT_LINK_CONTADO: 'https://example.invalid/never',
      }))
        vi.stubEnv(k, v);
      const [w] =
        await sql`INSERT INTO workspaces(slug,display_name,environment) VALUES(${slug},'Studyx','staging') RETURNING id`;
      await sql`INSERT INTO offerings(workspace_id,code,display_name,offering_type,status,description,price_type,price_amount,currency)
      VALUES (${w.id}::uuid,'ingles_2','Inglés Nivel 2','course','active','Formación en inglés.','fixed',360,'USD')`;
      const scope = { workspaceId: w.id, businessAccountId: waba, phoneNumberId: id, recipients: [phone] };
      const accepted: string[] = [],
        replies = [
          'Hola! Soy Emma, asesora de Studyx. Qué te gustaría aprender?',
          'Para qué te gustaría usar el inglés?',
        ];
      const model = vi.fn<typeof fetch>(async (url, init) => {
        expect(String(url)).toMatch(/^https:\/\/api\.deepseek\.com\//);
        const index = accepted.length;
        if (index === 1) expect(JSON.parse(String(init?.body)).instructions).toContain(replies[0]);
        return Response.json({
          output: [
            {
              type: 'message',
              content: [
                {
                  type: 'output_text',
                  text: JSON.stringify({
                    schema_version: 1,
                    move: {
                      schema_version: 1,
                      move: 'ask_course_information',
                      secondary_moves: [],
                      vetoes: [],
                      confidence: 1,
                    },
                    response: { messages: [replies[index]], call_offer: null },
                    proposed_action: { type: 'none' },
                    used_fact_ids: [],
                    used_memory_ids: [],
                    memory_candidates: [],
                  }),
                },
              ],
            },
          ],
        });
      });
      vi.stubGlobal('fetch', model);
      let rateLimited = false;
      const channel = new WhatsAppCloudChannel({
        phoneNumberId: id,
        accessToken: 'fake',
        graphApiVersion: 'v23.0',
        timeoutMs: 1000,
        integrationId: waba + ':' + id,
        fetchImpl: async (url, init) => {
          expect(String(url)).toBe('https://graph.facebook.com/v23.0/' + id + '/messages');
          const msg = JSON.parse(String(init?.body));
          expect(msg.to.replace(/^\+/, '')).toBe(phone.slice(1));
          if (accepted.length === 1 && !rateLimited) {
            rateLimited = true;
            return Response.json({ error: { code: 130429 } }, { status: 429 });
          }
          accepted.push(msg.text.body);
          return Response.json({ messages: [{ id: 'wamid.reply' + w.id + accepted.length }] });
        },
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as AddressInfo).port;
      const http = (method: string, path: string, raw?: string) =>
        new Promise<number>((resolve, reject) => {
          const req = request(
            {
              host: '127.0.0.1',
              port,
              path,
              method,
              headers: raw
                ? { 'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex') }
                : {},
            },
            (res) => {
              res.resume();
              resolve(res.statusCode!);
            },
          );
          req.on('error', reject);
          req.end(raw);
        });
      const path = '/api/webhooks/whatsapp';
      const post = (body: object) =>
        http(
          'POST',
          path,
          JSON.stringify({
            object: 'whatsapp_business_account',
            entry: [
              {
                id: waba,
                changes: [
                  {
                    field: 'messages',
                    value: { metadata: { phone_number_id: id }, messaging_product: 'whatsapp', ...body },
                  },
                ],
              },
            ],
          }),
        );
      const tick = () =>
        respondMetaTestTick(sql, scope, {
          prepare: (batch, trace) => prepareMetaTestTurn(batch, trace, 'fake'),
          send: (part, target, traceId) => sendMetaTestPart({ ...scope, part, phone: target, traceId }, channel),
        });
      try {
        expect(await http('GET', path + '?hub.mode=subscribe&hub.challenge=123&hub.verify_token=test')).toBe(200);
        expect(await http('GET', '/api/agent/ingest')).toBe(404);
        for (const [i, text] of ['Buenas', 'Me interesa inglés'].entries()) {
          const event = {
            messages: [
              {
                id: 'wamid.' + randomUUID(),
                timestamp: String(Math.floor(Date.now() / 1000)),
                from: phone.slice(1),
                type: 'text',
                text: { body: text },
              },
            ],
          };
          expect(await post(event)).toBe(200);
          expect(await post(event)).toBe(200);
          await ingestMetaTestTick(sql, scope, ingestMetaTestCapture);
          await sql`UPDATE inbound_batches SET due_at=now() WHERE id IN (SELECT preview_batch_id FROM studyx_private.whatsapp_webhook_inbox WHERE workspace_id=${w.id}::uuid) AND state='waiting'`;
          await tick();
          if (i === 1) {
            expect(rateLimited).toBe(true);
            expect(accepted).toHaveLength(1);
            const [retry] = await sql`SELECT j.batch_id, j.state FROM studyx_private.meta_test_batches j
              JOIN studyx_private.whatsapp_webhook_inbox i ON i.id=j.capture_id
              WHERE i.workspace_id=${w.id}::uuid AND j.state='pending'`;
            expect(retry?.state).toBe('pending');
            await sql`UPDATE studyx_private.meta_test_deliveries SET retry_available_at=now()-interval '1 second'
              WHERE workspace_id=${w.id} AND retry_available_at IS NOT NULL`;
            await sql`UPDATE studyx_private.meta_test_batches SET available_at=now() WHERE batch_id=${retry.batch_id}`;
            await tick();
          }
          const jobs = await sql`SELECT state,last_reason FROM studyx_private.meta_test_batches j
          JOIN studyx_private.whatsapp_webhook_inbox i ON j.capture_id=i.id WHERE i.workspace_id=${w.id}::uuid`;
          expect({ accepted, jobs: [...jobs].map((x) => x.last_reason) }).toEqual({
            accepted: replies.slice(0, i + 1),
            jobs: Array(i + 1).fill(null),
          });
          expect(
            await post({
              statuses: [
                {
                  id: 'wamid.reply' + w.id + (i + 1),
                  status: 'read',
                  recipient_id: phone.slice(1),
                  timestamp: String(Math.floor(Date.now() / 1000)),
                },
              ],
            }),
          ).toBe(200);
          await reconcileMetaTestStatuses(w.id, waba, id);
        }
        expect(model).toHaveBeenCalledTimes(2);
        const [proof] =
          await sql`SELECT count(*)::int AS read FROM studyx_private.meta_test_deliveries WHERE workspace_id=${w.id} AND read_at IS NOT NULL`;
        expect(proof.read).toBe(2);
      } finally {
        await sql.end();
      }
    });
  },
);
