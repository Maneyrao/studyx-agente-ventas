/**
 * C-14: a stale ambiguous dispatch is closed as failed only when the provider confirms it has no such call.
 * A found call is attached later by dispatchCall; a failed lookup keeps the call fenced (never re-dialled).
 */
export async function expireAmbiguousDispatchIfProviderHasNoCall(input: {
  stale: boolean;
  callId: string;
  findCallByInternalId: (id: string) => Promise<unknown | null>;
  expire: () => Promise<boolean>;
}): Promise<boolean> {
  if (!input.stale) return false;
  const providerHasNoCall = await input.findCallByInternalId(input.callId).then(found => found === null, () => false);
  return providerHasNoCall && input.expire();
}
