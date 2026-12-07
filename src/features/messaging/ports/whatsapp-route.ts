/** Provider ownership and customer identity are scoped to a business number. */
export type WhatsAppScope = { workspaceId: string; wabaId: string; phoneNumberId: string };
export type WhatsAppOwner = 'botpress' | 'meta' | 'paused';
export type WhatsAppRoute = WhatsAppScope & { owner: WhatsAppOwner; revision: number };
export type WhatsAppRouteReservation = WhatsAppRoute & { token: string };
export interface WhatsAppRouteStore {
  resolve(scope: WhatsAppScope): Promise<WhatsAppRoute | null>;
  create(scope: WhatsAppScope, owner: WhatsAppOwner): Promise<WhatsAppRoute | null>;
  changeOwner(scope: WhatsAppScope, expectedRevision: number, owner: WhatsAppOwner): Promise<WhatsAppRoute | null>;
  reserve(scope: WhatsAppScope, owner: Exclude<WhatsAppOwner, 'paused'>, revision: number): Promise<WhatsAppRouteReservation | null>;
  /** uncertain retains the fence; later reconciliation must use the same token. */
  release(scope: WhatsAppScope, token: string, outcome: 'confirmed' | 'not_sent' | 'uncertain'): Promise<boolean>;
  wasMigrated(scope: WhatsAppScope): Promise<boolean>;
}
