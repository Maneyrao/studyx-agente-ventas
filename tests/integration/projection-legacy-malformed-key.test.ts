import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';
import { sql } from '@/lib/db/orchestrator';
import { flushSheetProjections } from '@/lib/services/projection.service';
import { FakeSheetsProvider } from '@/lib/providers/sheets/fake-sheets-provider';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end(); await sql.end(); });
afterEach(() => vi.unstubAllEnvs());

run('legacy Sheets layout tolerates malformed projection identities', () => {
  it.each(['workspace', 'contact'] as const)('preserves a malformed %s key without blocking a valid row', async malformed => {
    const tx = db!;
    {
      const slug = `legacy-malformed-${randomUUID()}`;
      vi.stubEnv('BUSINESS_WORKSPACE_SLUG', slug);
      const [workspace] = await tx`INSERT INTO workspaces(slug,display_name) VALUES(${slug},'Legacy projection fixture') RETURNING id`;
      const [contact] = await tx`INSERT INTO contacts(phone,channel_origin) VALUES(${`+1512${randomInt(10000000,99999999)}`},'whatsapp') RETURNING id`;
      await tx`INSERT INTO workspace_contacts(workspace_id,contact_id) VALUES(${workspace.id}::uuid,${contact.id}::uuid)`;
      const badKey = `lead:${malformed === 'workspace' ? `${workspace.id}-invalid` : workspace.id}:${malformed === 'contact' ? `${contact.id}-invalid` : contact.id}`;
      const goodKey = `lead:${workspace.id}:${contact.id}`;
      const badSheet = `bad-${randomUUID()}`, goodSheet = `valid-${randomUUID()}`;
      const payload = { nombre:'Synthetic Lead',email:'legacy@example.test',curso_interes:'Synthetic Course' };
      for (const [projectionKey, spreadsheet] of [[badKey,badSheet],[goodKey,goodSheet]]) {
        await tx`INSERT INTO sheet_projection_rows(projection_key,workspace_id,projection_type,spreadsheet_id,tab_name,row_number,
          payload,payload_hash,source_order,available_at)
          VALUES(${projectionKey},${workspace.id}::uuid,'lead',${spreadsheet},'Leads',2,${tx.json(payload)},${'a'.repeat(64)},7,now()-interval '1 day')`;
      }
      const before = await tx`SELECT id,projection_key,workspace_id,spreadsheet_id,tab_name,row_number,source_order,source_key,created_at
        FROM sheet_projection_rows WHERE workspace_id=${workspace.id}::uuid ORDER BY projection_key`;
      const provider = new FakeSheetsProvider();
      // The global worker has a ten-row cap; other fixture rows may precede
      // ours. Drain bounded batches without resetting any unrelated work.
      for(let round=0;round<32;round++) {
        await flushSheetProjections({worker_id:`legacy-malformed-${randomUUID()}`,limit:10},{sql:tx,provider});
        const [good]=await tx`SELECT state FROM sheet_projection_rows WHERE projection_key=${goodKey}`;
        const [bad]=await tx`SELECT state FROM sheet_projection_rows WHERE projection_key=${badKey}`;
        if(good.state==='projected' && ['leased','failed_retryable'].includes(bad.state)) break;
      }
      expect(provider.calls.filter(call=>call.spreadsheetId===badSheet)).toHaveLength(0);
      expect(provider.calls.filter(call=>call.spreadsheetId===goodSheet)).toHaveLength(1);
      expect(await tx`SELECT id,projection_key,workspace_id,spreadsheet_id,tab_name,row_number,source_order,source_key,created_at
        FROM sheet_projection_rows WHERE workspace_id=${workspace.id}::uuid ORDER BY projection_key`).toEqual(before);
      const rows = await tx`SELECT projection_key,state,error_code,payload FROM sheet_projection_rows
        WHERE workspace_id=${workspace.id}::uuid ORDER BY projection_key`;
      expect(rows).toHaveLength(2);
      expect(rows.find(row=>row.projection_key===goodKey)).toMatchObject({state:'projected',error_code:null,
        payload:{nombre:payload.nombre,mail:payload.email,tipo_de_curso:payload.curso_interes}});
      const bad = rows.find(row=>row.projection_key===badKey)!;
      expect(bad.payload).toMatchObject({nombre:payload.nombre,mail:payload.email,tipo_de_curso:payload.curso_interes});
      // Invalid contact UUIDs fail inside the per-row boundary. A malformed
      // workspace instead fails the canonical-key authorization and stays leased.
      expect(bad).toMatchObject(malformed==='contact'
        ? {state:'failed_retryable',error_code:'PROJECTION_FAILED'} : {state:'leased',error_code:null});
    }
  });
});
