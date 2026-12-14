/** These outcomes prove this invocation stopped before starting a provider request. */
export function isWhatsAppOperationalHold(reason: string | null | undefined): boolean {
  return !!reason && new Set([
    'DIRECT_DISABLED', 'META_SCOPE_NOT_CONFIGURED', 'WHATSAPP_OWNER_NOT_CONFIGURED',
    'WHATSAPP_MIGRATED_SCOPE_UNAVAILABLE', 'WHATSAPP_SCHEDULE_OWNER_CHANGED',
    'WHATSAPP_ROUTE_PAUSED_OR_UNBOUND', 'WHATSAPP_ROUTE_STALE_OR_IN_FLIGHT',
    'SEND_INTENT_OWNER_CHANGED', 'META_TEMPLATE_SCOPE_MISMATCH', 'CONTACT_INBOUND_PENDING', 'WHATSAPP_OTHER_LINE',
  ]).has(reason);
}
