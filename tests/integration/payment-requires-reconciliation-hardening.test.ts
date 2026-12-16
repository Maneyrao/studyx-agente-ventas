import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { openLocalTestDatabase } from '../helpers/db';

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const db = process.env.TEST_DATABASE_URL ? openLocalTestDatabase() : null;
afterAll(async () => { await db?.end(); });

run('payment_requires_reconciliation_v1 hardening', () => {
  it('pins search_path to pg_catalog, public', async () => {
    const [fn] = await db!<{ proconfig: string[] | null; prosecdef: boolean }[]>`
      SELECT proconfig, prosecdef FROM pg_proc WHERE oid = 'public.payment_requires_reconciliation_v1(uuid)'::regprocedure`;
    expect(fn.proconfig).toContain('search_path=pg_catalog, public');
    expect(fn.prosecdef).toBe(false);
  });

  it('is executable only by the operational roles', async () => {
    const can = async (role: string) => (await db!<{ ok: boolean }[]>`
      SELECT has_function_privilege(${role}, 'public.payment_requires_reconciliation_v1(uuid)', 'EXECUTE') AS ok`)[0].ok;
    expect(await can('orchestrator_role')).toBe(true);
    expect(await can('service_role')).toBe(true);
    expect(await can('anon')).toBe(false);
    expect(await can('authenticated')).toBe(false);
    const [pub] = await db!<{ acl: string[] | null }[]>`
      SELECT proacl::text[] AS acl FROM pg_proc WHERE oid = 'public.payment_requires_reconciliation_v1(uuid)'::regprocedure`;
    expect((pub.acl ?? []).some(entry => entry.startsWith('='))).toBe(false);
  });

  it('keeps returning false for a payment without supersession or open case, and for an unknown id', async () => {
    const [{ id }] = await db!<{ id: string }[]>`SELECT p.id FROM payments p LIMIT 1`.then(r => r.length ? r : [{ id: randomUUID() }]);
    const [row] = await db!<{ a: boolean; b: boolean }[]>`
      SELECT public.payment_requires_reconciliation_v1(${id}::uuid) AS a,
             public.payment_requires_reconciliation_v1(${randomUUID()}::uuid) AS b`;
    expect(row).toEqual({ a: false, b: false });
  });
});
