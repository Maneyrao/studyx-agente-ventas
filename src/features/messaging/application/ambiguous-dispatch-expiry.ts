/**
 * C-14: a stale ambiguous dispatch (no provider id, no event after N minutes) is closed as failed, never re-dialled.
 * Two kinds of evidence, and the result says which one was used:
 *  - `PROVIDER_CONFIRMED_ABSENT`: the provider really supports lookup by internal id and answered "no such call".
 *  - `NO_EVENTS_IN_WINDOW`: the provider cannot be asked (Xendra's lookup is a stub that always returns null, which
 *    proves nothing), so the call must also have produced no correlated call_event at all in the window.
 * A found call is attached later by dispatchCall; a failed lookup keeps the call fenced.
 */
export type AmbiguousExpiryReason = 'PROVIDER_CONFIRMED_ABSENT' | 'NO_EVENTS_IN_WINDOW';

export async function expireAmbiguousDispatchIfNoEvidenceOfCall(input: {
  stale: boolean;
  callId: string;
  provider: {
    supportsLookupByInternalId?: boolean;
    findCallByInternalId: (id: string) => Promise<unknown | null>;
  };
  hasCorrelatedEvents: (callId: string) => Promise<boolean>;
  expire: (reason: AmbiguousExpiryReason) => Promise<boolean>;
}): Promise<{ expired: boolean; reason?: AmbiguousExpiryReason }> {
  if (!input.stale) return { expired: false };
  if (input.provider.supportsLookupByInternalId === true) {
    const absent = await input.provider.findCallByInternalId(input.callId).then(found => found === null, () => false);
    return absent && await input.expire('PROVIDER_CONFIRMED_ABSENT')
      ? { expired: true, reason: 'PROVIDER_CONFIRMED_ABSENT' } : { expired: false };
  }
  // No lookup: silence is the only evidence. Any event for this call means it existed (even if still unattached).
  const events = await input.hasCorrelatedEvents(input.callId).catch(() => true);
  return !events && await input.expire('NO_EVENTS_IN_WINDOW')
    ? { expired: true, reason: 'NO_EVENTS_IN_WINDOW' } : { expired: false };
}
