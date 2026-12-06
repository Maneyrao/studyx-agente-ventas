/** Read-only lookup of the sender under the selected WABA. Never posts a message. */
export async function checkMetaTestNumber(
  opts: { version: string; waba: string; id: string; token: string },
  get: typeof fetch = fetch,
) {
  let after: string | undefined;
  for (let page = 0; page < 30; page++) {
    const url = new URL(`https://graph.facebook.com/${opts.version}/${opts.waba}/phone_numbers`);
    url.searchParams.set('fields', 'id,display_phone_number');
    url.searchParams.set('limit', '100');
    if (after) url.searchParams.set('after', after);
    const result = await get(url, {
      headers: { authorization: `Bearer ${opts.token}` },
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
    });
    if (!result.ok) throw new Error('META_TEST_GRAPH_NUMBER_LOOKUP_FAILED');
    const data = (await result.json()) as {
      data?: Array<{ id: string; display_phone_number?: string }>;
      paging?: { next?: string; cursors?: { after?: string } };
    };
    const num = data.data?.find((n) => n.id === opts.id);
    if (num) {
      const digits = String(num.display_phone_number ?? '').replace(/\D/g, '');
      if (!/^[1-9]\d{7,14}$/.test(digits) || digits === '17869164375')
        throw new Error('META_TEST_WRONG_SENDING_NUMBER');
      return;
    }
    // Never follow a remote full URL with the bearer token.
    if (!data.paging?.next || !data.paging.cursors?.after || data.paging.cursors.after === after) break;
    after = data.paging.cursors.after;
  }
  throw new Error('META_TEST_NUMBER_NOT_IN_ACCOUNT');
}
