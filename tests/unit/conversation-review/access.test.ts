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
const data = vi.hoisted(() => ({ createReviewNote: vi.fn(), createReviewRating: vi.fn() }));
vi.mock('@/lib/conversation-review/store', () => data);
const navigation = vi.hoisted(() => ({ redirect: vi.fn() }));
vi.mock('next/navigation', () => navigation);
const cache = vi.hoisted(() => ({ revalidatePath: vi.fn() }));
vi.mock('next/cache', () => cache);

import { currentReviewer, signInReviewer, signOutReviewer } from '@/lib/conversation-review/auth';
import { renewReviewSession, saveNote, saveRating, startReviewEvents } from '@/app/revision/actions';

const gabi = '10000000-0000-4000-8000-000000000001';
const lucas = '10000000-0000-4000-8000-000000000002';
const unknown = '10000000-0000-4000-8000-000000000003';
const allowlist = JSON.stringify({ [gabi]: { name: 'Gabi', role: 'reviewer' }, [lucas]: { name: 'Lucas', role: 'admin' } });
const user = (id: string) => ({ id, email_confirmed_at: '2026-12-02', user_metadata: { role: 'admin' } });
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

  it('does not return event credentials to public or unapproved sessions', async () => {
    vi.stubEnv('STUDYX_REVIEW_EVENTS_ENABLED', '1');
    expect(await startReviewEvents()).toBeNull();
    auth.cookieGet.mockReturnValue({ value: 'test-access-token' });
    auth.getUser.mockResolvedValue({ data: { user: user(unknown) }, error: null });
    expect(await startReviewEvents()).toBeNull();
    auth.getUser.mockResolvedValue({ data: { user: user(gabi) }, error: null });
    expect(await startReviewEvents()).toEqual({
      url: 'https://auth.example.test', key: 'fake-publishable', token: 'test-access-token',
    });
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

  it('renews with the refresh token without extending the absolute end, and rechecks membership', async () => {
    const until = Math.floor(Date.now() / 1000) + 600;
    auth.cookieGet.mockReturnValue({ value: `${until}:old-refresh` });
    auth.refreshSession.mockResolvedValue({ data: { user: user(gabi), session: {
      access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600,
    } }, error: null });
    expect(await renewReviewSession()).toBe(true);
    expect(auth.refreshSession).toHaveBeenCalledWith({ refresh_token: 'old-refresh' });
    expect(auth.cookieSet).toHaveBeenCalledWith('studyx_review_refresh', `${until}:new-refresh`,
      expect.objectContaining({ maxAge: expect.any(Number) }));
    auth.refreshSession.mockResolvedValue({ data: { user: user(unknown), session: {
      access_token: 'x', refresh_token: 'y', expires_in: 3600,
    } }, error: null });
    expect(await renewReviewSession()).toBe(false);
    auth.cookieGet.mockReturnValue({ value: `${Math.floor(Date.now() / 1000) - 5}:old-refresh` });
    auth.refreshSession.mockResolvedValue({ data: { user: user(gabi), session: {
      access_token: 'x', refresh_token: 'y', expires_in: 3600,
    } }, error: null });
    expect(await renewReviewSession()).toBe(false);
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
