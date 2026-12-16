import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decodeReviewListCursor, encodeReviewListCursor, mayReadDiagnostics, reviewMemberFor,
} from '@/lib/conversation-review/access';

const auth = vi.hoisted(() => ({
  getUser: vi.fn(), signInWithPassword: vi.fn(), refreshSession: vi.fn(), setSession: vi.fn(), signOut: vi.fn(),
  cookieGet: vi.fn(), cookieSet: vi.fn(),
}));
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({ auth: { getUser: auth.getUser, signInWithPassword: auth.signInWithPassword, refreshSession: auth.refreshSession, setSession: auth.setSession, signOut: auth.signOut } }),
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: auth.cookieGet, set: auth.cookieSet }),
}));
const data = vi.hoisted(() => ({ createReviewNote: vi.fn(), createReviewRating: vi.fn(), createReviewReason: vi.fn(), latestActivityMark: vi.fn() }));
vi.mock('@/lib/conversation-review/store', () => data);
const navigation = vi.hoisted(() => ({ redirect: vi.fn() }));
vi.mock('next/navigation', () => navigation);
const cache = vi.hoisted(() => ({ revalidatePath: vi.fn() }));
vi.mock('next/cache', () => cache);

import { currentReviewer, signInReviewer, signOutReviewer } from '@/lib/conversation-review/auth';
import { latestReviewActivity, renewReviewSession, saveNote, saveRating, saveReason } from '@/app/revision/actions';

const gabi = '10000000-0000-4000-8000-000000000001';
const lucas = '10000000-0000-4000-8000-000000000002';
const unknown = '10000000-0000-4000-8000-000000000003';
const allowlist = JSON.stringify({ [gabi]: { name: 'Gabi', role: 'reviewer' }, [lucas]: { name: 'Lucas', role: 'admin' } });
const user = (id: string) => ({ id, email_confirmed_at: '2026-12-02', user_metadata: { role: 'admin' } });
const jwt = (loginAt: number | null) => {
  const body = { amr: loginAt === null ? [] : [{ method: 'password', timestamp: loginAt + 30 }, { method: 'password', timestamp: loginAt }] };
  return `h.${Buffer.from(JSON.stringify(body)).toString('base64url')}.s`;
};
const form = () => {
  const input = new FormData();
  input.set('noteId', '10000000-0000-4000-8000-000000000004');
  input.set('conversationId', '10000000-0000-4000-8000-000000000005');
  input.set('body', '  Preguntó lo mismo dos veces.  ');
  input.set('authorId', lucas);
  input.set('role', 'admin');
  return input;
};

describe('private conversation review', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('STUDYX_REVIEW_SUPABASE_URL', 'https://auth.example.test');
    vi.stubEnv('STUDYX_REVIEW_SUPABASE_PUBLISHABLE_KEY', 'fake-publishable');
    vi.stubEnv('STUDYX_REVIEW_DATABASE_URL', 'postgresql://unused.example.test/test');
    vi.stubEnv('STUDYX_REVIEW_MEMBERS', allowlist);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('uses only server roles and denies malformed configuration', () => {
    expect(mayReadDiagnostics(reviewMemberFor(lucas, allowlist))).toBe(true);
    expect(mayReadDiagnostics(reviewMemberFor(gabi, allowlist))).toBe(false);
    expect(reviewMemberFor(unknown, allowlist)).toBeNull();
    expect(reviewMemberFor(gabi, '{ bad json')).toBeNull();
  });

  it('preserves the observed cursor at database timestamp precision', () => {
    const cursor = { id: gabi, at: '2026-12-02T16:35:07.123456Z' };
    expect(decodeReviewListCursor(encodeReviewListCursor(cursor))).toEqual(cursor);
    expect(decodeReviewListCursor(gabi)).toBeUndefined();
    expect(decodeReviewListCursor(`2026-13-02T16:35:07.123456Z~${gabi}`)).toBeUndefined();
    expect(decodeReviewListCursor(`${cursor.at}~${gabi}~extra`)).toBeUndefined();
  });

  it('rejects visitors and valid accounts outside the allowlist', async () => {
    expect(await currentReviewer()).toBeNull();
    expect(auth.getUser).not.toHaveBeenCalled();
    auth.cookieGet.mockReturnValue({ value: 'test-access-token' });
    auth.getUser.mockResolvedValue({ data: { user: user(unknown) }, error: null });
    expect(await currentReviewer()).toBeNull();
    expect(auth.getUser).toHaveBeenCalledWith('test-access-token');
    auth.getUser.mockResolvedValue({ data: { user: { ...user(gabi), is_anonymous: true } }, error: null });
    expect(await currentReviewer()).toBeNull();
  });

  it('gives the activity mark only to approved sessions', async () => {
    expect(await latestReviewActivity()).toBeNull();
    auth.cookieGet.mockReturnValue({ value: 'test-access-token' });
    auth.getUser.mockResolvedValue({ data: { user: user(unknown) }, error: null });
    expect(await latestReviewActivity()).toBeNull();
    expect(data.latestActivityMark).not.toHaveBeenCalled();
    auth.getUser.mockResolvedValue({ data: { user: user(gabi) }, error: null });
    data.latestActivityMark.mockResolvedValue('2026-12-16 10:00:00+00');
    expect(await latestReviewActivity()).toBe('2026-12-16 10:00:00+00');
  });

  it('issues an httpOnly access cookie and a refresh cookie capped at 8 hours, and clears both on logout', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    auth.signInWithPassword.mockResolvedValue({ data: { user: user(gabi), session: {
      access_token: 'test-access-token', refresh_token: 'test-refresh', expires_in: 7200,
    } }, error: null });
    expect(await signInReviewer('gabi@example.test', 'test-only')).toBe(true);
    expect(auth.cookieSet).toHaveBeenCalledWith('studyx_review_session', 'test-access-token',
      { httpOnly: true, secure: true, sameSite: 'lax', path: '/revision', maxAge: 3600 });
    expect(auth.cookieSet).toHaveBeenCalledWith('studyx_review_refresh', expect.stringMatching(/^\d+:test-refresh$/u),
      expect.objectContaining({ httpOnly: true, path: '/revision', maxAge: 8 * 3600 }));
    auth.cookieGet.mockImplementation((name: string) => ({ value: name === 'studyx_review_refresh' ? '99:test-refresh' : 'test-access-token' }));
    await signOutReviewer();
    expect(auth.setSession).toHaveBeenCalledWith({ access_token: 'test-access-token', refresh_token: 'test-refresh' });
    expect(auth.signOut).toHaveBeenCalledWith({ scope: 'local' });
    for (const name of ['studyx_review_session', 'studyx_review_refresh']) {
      expect(auth.cookieSet).toHaveBeenCalledWith(name, '',
        expect.objectContaining({ path: '/revision', maxAge: 0 }));
    }
  });

  it('clears the cookies even when server-side revocation fails', async () => {
    auth.cookieGet.mockReturnValue({ value: '99:x' });
    auth.setSession.mockRejectedValue(new Error('offline'));
    await signOutReviewer();
    expect(auth.cookieSet).toHaveBeenCalledWith('studyx_review_refresh', '', expect.objectContaining({ maxAge: 0 }));
  });

  it('renews with the refresh token, capping the session by the login time signed in the token', async () => {
    const now = Math.floor(Date.now() / 1000);
    const renewed = (id: string, loginAt: number | null) => ({ data: { user: user(id), session: {
      access_token: jwt(loginAt), refresh_token: 'new-refresh', expires_in: 3600,
    } }, error: null });
    auth.cookieGet.mockReturnValue({ value: `${now + 600}:old-refresh` });
    auth.refreshSession.mockResolvedValue(renewed(gabi, now - 3600));
    expect(await renewReviewSession()).toBe(true);
    expect(auth.refreshSession).toHaveBeenCalledWith({ refresh_token: 'old-refresh' });
    expect(auth.cookieSet).toHaveBeenCalledWith('studyx_review_refresh', `${now - 3600 + 8 * 3600}:new-refresh`,
      expect.objectContaining({ maxAge: expect.any(Number) }));
    expect(auth.signOut).not.toHaveBeenCalled();
    // Member removed from the allowlist, or no signed login time: refused and the new session revoked.
    for (const result of [renewed(unknown, now), renewed(gabi, null)]) {
      auth.signOut.mockClear();
      auth.cookieSet.mockClear();
      auth.refreshSession.mockResolvedValue(result);
      expect(await renewReviewSession()).toBe(false);
      expect(auth.signOut).toHaveBeenCalledWith({ scope: 'local' });
      expect(auth.cookieSet).toHaveBeenCalledWith('studyx_review_session', '', expect.objectContaining({ maxAge: 0 }));
    }
  });

  it('denies renewal past 8 hours even if the cookie end is tampered with', async () => {
    const now = Math.floor(Date.now() / 1000);
    auth.cookieGet.mockReturnValue({ value: `${now + 99999}:old-refresh` });
    auth.refreshSession.mockResolvedValue({ data: { user: user(gabi), session: {
      access_token: jwt(now - 9 * 3600), refresh_token: 'new-refresh', expires_in: 3600,
    } }, error: null });
    expect(await renewReviewSession()).toBe(false);
    expect(auth.signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(auth.cookieSet).not.toHaveBeenCalledWith('studyx_review_session', 'new-access', expect.anything());
    expect(auth.cookieSet).toHaveBeenCalledWith('studyx_review_refresh', '', expect.objectContaining({ maxAge: 0 }));
  });

  it('revokes through the refresh token on logout when the access cookie is gone', async () => {
    auth.cookieGet.mockImplementation((name: string) =>
      name === 'studyx_review_refresh' ? { value: '99:test-refresh' } : undefined);
    auth.refreshSession.mockResolvedValue({ data: {}, error: null });
    await signOutReviewer();
    expect(auth.refreshSession).toHaveBeenCalledWith({ refresh_token: 'test-refresh' });
    expect(auth.signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(auth.cookieSet).toHaveBeenCalledWith('studyx_review_refresh', '', expect.objectContaining({ maxAge: 0 }));
  });

  it('refuses to write without verified membership and attributes notes on the server', async () => {
    expect((await saveNote({}, form())).error).toMatch(/caducó/u);
    expect(data.createReviewNote).not.toHaveBeenCalled();
    auth.cookieGet.mockReturnValue({ value: 'test-access-token' });
    auth.getUser.mockResolvedValue({ data: { user: user(gabi) }, error: null });
    data.createReviewNote.mockResolvedValue(true);
    expect(await saveNote({}, form())).toEqual({ saved: true });
    expect(data.createReviewNote).toHaveBeenCalledWith({
      id: '10000000-0000-4000-8000-000000000004',
      conversationId: '10000000-0000-4000-8000-000000000005',
      messageId: null, body: 'Preguntó lo mismo dos veces.',
    }, { id: gabi, name: 'Gabi', role: 'reviewer' });
    expect(cache.revalidatePath).toHaveBeenCalledWith('/revision');
  });

  it('lets a reviewer mark the no-sale reason, with a note capped at 200 characters', async () => {
    const input = new FormData();
    input.set('reasonId', '10000000-0000-4000-8000-000000000007');
    input.set('conversationId', '10000000-0000-4000-8000-000000000005');
    input.set('reason', 'precio');
    input.set('note', '  caro  ');
    expect((await saveReason({}, input)).error).toMatch(/caducó/u);
    auth.cookieGet.mockReturnValue({ value: 'test-access-token' });
    auth.getUser.mockResolvedValue({ data: { user: user(gabi) }, error: null });
    data.createReviewReason.mockResolvedValue(true);
    expect(await saveReason({}, input)).toEqual({ saved: true });
    expect(data.createReviewReason).toHaveBeenCalledWith(expect.objectContaining({ reason: 'precio', note: 'caro' }),
      { id: gabi, name: 'Gabi', role: 'reviewer' });
    input.set('note', 'x'.repeat(201));
    expect((await saveReason({}, input)).error).toMatch(/200/u);
    input.set('note', '');
    input.set('reason', 'inventado');
    expect((await saveReason({}, input)).error).toMatch(/motivo/u);
  });

  it('blocks adding or dropping ratings from a reviewer and leaves rating access to admins', async () => {
    const input = form();
    input.set('ratingId', '10000000-0000-4000-8000-000000000006');
    input.set('rating', 'negative');
    input.set('purchased', 'true');
    expect((await saveRating({}, input)).error).toMatch(/caducó/u);
    expect(data.createReviewRating).not.toHaveBeenCalled();
    auth.cookieGet.mockReturnValue({ value: 'test-access-token' });
    auth.getUser.mockResolvedValue({ data: { user: user(gabi) }, error: null });
    expect((await saveRating({}, input)).error).toMatch(/Sólo administración/u);
    input.set('rating', 'unrated');
    expect((await saveRating({}, input)).error).toMatch(/Sólo administración/u);
    expect(data.createReviewRating).not.toHaveBeenCalled();
    auth.getUser.mockResolvedValue({ data: { user: user(lucas) }, error: null });
    input.set('rating', 'paid');
    expect((await saveRating({}, input)).error).toMatch(/válida/u);
    expect(data.createReviewRating).not.toHaveBeenCalled();
    input.set('rating', 'negative');
    data.createReviewRating.mockResolvedValue(true);
    expect(await saveRating({}, input)).toEqual({ saved: true });
    expect(data.createReviewRating).toHaveBeenCalledWith({
      id: '10000000-0000-4000-8000-000000000006',
      conversationId: '10000000-0000-4000-8000-000000000005', rating: 'negative',
    }, { id: lucas, name: 'Lucas', role: 'admin' });
    expect(cache.revalidatePath).toHaveBeenCalledWith('/revision');
  });
});
