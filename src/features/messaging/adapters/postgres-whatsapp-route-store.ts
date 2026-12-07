import { sql } from '@/lib/db/orchestrator';
import type { DbClient } from '@/lib/db/types';
import type { WhatsAppOwner, WhatsAppRoute, WhatsAppRouteReservation, WhatsAppRouteStore, WhatsAppScope } from '../ports/whatsapp-route';

type Row = { owner: WhatsAppOwner; revision: string | number; reservation_token?: string };
function route(scope: WhatsAppScope, row?: Row): WhatsAppRoute | null {
  return row ? { ...scope, owner: row.owner, revision: Number(row.revision) } : null;
}
export class PostgresWhatsAppRouteStore implements WhatsAppRouteStore {
  constructor(private readonly db: DbClient = sql) {}
  async resolve(scope: WhatsAppScope) {
    const [row] = await this.db<Row[]>`SELECT owner, revision FROM studyx_private.whatsapp_routes
      WHERE workspace_id=${scope.workspaceId}::uuid AND waba_id=${scope.wabaId} AND phone_number_id=${scope.phoneNumberId}`;
    return route(scope, row);
  }
  async create(scope: WhatsAppScope, owner: WhatsAppOwner) {
    const [row] = await this.db<Row[]>`SELECT * FROM studyx_private.whatsapp_route_create(
      ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${owner})`;
    return route(scope, row);
  }
  async changeOwner(scope: WhatsAppScope, expectedRevision: number, owner: WhatsAppOwner) {
    const [row] = await this.db<Row[]>`SELECT * FROM studyx_private.whatsapp_route_change(
      ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${expectedRevision}::bigint,${owner})`;
    return route(scope, row);
  }
  async reserve(scope: WhatsAppScope, owner: 'meta' | 'botpress', revision: number): Promise<WhatsAppRouteReservation | null> {
    const [row] = await this.db<Row[]>`SELECT * FROM studyx_private.whatsapp_route_reserve(
      ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${revision}::bigint,${owner})`;
    const resolved = route(scope, row);
    return resolved && row?.reservation_token ? { ...resolved, token: row.reservation_token } : null;
  }
  async release(scope: WhatsAppScope, token: string, outcome: 'confirmed' | 'not_sent' | 'uncertain') {
    const [row] = await this.db<{ released: boolean }[]>`SELECT studyx_private.whatsapp_route_release(
      ${scope.workspaceId}::uuid,${scope.wabaId},${scope.phoneNumberId},${token}::uuid,${outcome}) AS released`;
    return row.released;
  }
  async wasMigrated(scope: WhatsAppScope) {
    const [row] = await this.db<{ found: boolean }[]>`SELECT EXISTS(SELECT 1 FROM studyx_private.whatsapp_route_history
      WHERE workspace_id=${scope.workspaceId}::uuid AND waba_id=${scope.wabaId} AND phone_number_id=${scope.phoneNumberId}) AS found`;
    return row.found;
  }
}
