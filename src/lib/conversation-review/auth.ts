import { createClient } from '@supabase/supabase-js';
import { cookies } from 'next/headers';
import { reviewMemberFor } from './access';

export const reviewCookie = 'studyx_review_session';
export const refreshCookie = 'studyx_review_refresh';
const cookiePath = '/revision';
const sessionSeconds = 8 * 3600;

function config() {
  const url = process.env.STUDYX_REVIEW_SUPABASE_URL?.trim();
  const apiKey = process.env.STUDYX_REVIEW_SUPABASE_PUBLISHABLE_KEY?.trim();
  const allowlist = process.env.STUDYX_REVIEW_MEMBERS;
  return url && apiKey && allowlist && process.env.STUDYX_REVIEW_DATABASE_URL
    ? { url, apiKey, allowlist }
    : null;
}

function authClient(settings: NonNullable<ReturnType<typeof config>>) {
  return createClient(settings.url, settings.apiKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (input, init) => fetch(input, { ...init, cache: 'no-store', signal: AbortSignal.timeout(6000) }) },
  }).auth;
}

export function reviewEnabled() {
  return config() !== null;
}

async function verifiedSession() {
  const settings = config();
  const token = (await cookies()).get(reviewCookie)?.value;
  if (!token || !settings) return null;
  const { data, error } = await authClient(settings).getUser(token);
  const user = data?.user;
  if (error || !user || user.is_anonymous || !user.email_confirmed_at) return null;
  const member = reviewMemberFor(user.id, settings.allowlist);
  return member ? { member, settings, token } : null;
}

export async function currentReviewer() {
  return (await verifiedSession())?.member ?? null;
}

export async function reviewLiveCredentials() {
  if (process.env.STUDYX_REVIEW_EVENTS_ENABLED !== '1') return null;
  const session = await verifiedSession();
  return session ? { url: session.settings.url, key: session.settings.apiKey, token: session.token } : null;
}

async function writeSession(
  session: { access_token: string; refresh_token: string; expires_in: number }, until: number,
) {
  const remaining = until - Math.floor(Date.now() / 1000);
  if (remaining <= 0) return false;
  const jar = await cookies();
  const base = {
    httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax' as const, path: cookiePath,
  };
  jar.set(reviewCookie, session.access_token, { ...base, maxAge: Math.min(session.expires_in, 3600, remaining) });
  // The absolute end of the session travels with the token, so renewing never extends it.
  jar.set(refreshCookie, `${until}:${session.refresh_token}`, { ...base, maxAge: remaining });
  return true;
}

export async function signInReviewer(email: string, password: string) {
  const settings = config();
  if (!settings) return false;
  const { data, error } = await authClient(settings).signInWithPassword({ email, password });
  if (error?.code === 'email_not_confirmed') return 'unconfirmed' as const;
  const { user, session } = data;
  if (error || !session || !user || user.is_anonymous || !user.email_confirmed_at
    || !reviewMemberFor(user.id, settings.allowlist)) return false;
  return writeSession(session, Math.floor(Date.now() / 1000) + sessionSeconds);
}

// Exchange the refresh token for a new access token, re-checking the allowlist.
export async function renewReviewer() {
  const settings = config();
  const stored = (await cookies()).get(refreshCookie)?.value;
  if (!settings || !stored) return null;
  const split = stored.indexOf(':');
  const until = Number(stored.slice(0, split));
  const refresh_token = stored.slice(split + 1);
  if (split < 1 || !Number.isFinite(until) || !refresh_token) return null;
  const { data, error } = await authClient(settings).refreshSession({ refresh_token });
  const { user, session } = data;
  if (error || !session || !user || user.is_anonymous || !user.email_confirmed_at) return null;
  const member = reviewMemberFor(user.id, settings.allowlist);
  return member && await writeSession(session, until) ? member : null;
}

export async function signOutReviewer() {
  const jar = await cookies();
  // Revoke the session in Supabase first (publishable key only). Cookies are cleared even if this fails.
  try {
    const settings = config();
    const access_token = jar.get(reviewCookie)?.value;
    const refresh_token = jar.get(refreshCookie)?.value?.split(':').slice(1).join(':');
    if (settings && access_token && refresh_token) {
      const auth = authClient(settings);
      await auth.setSession({ access_token, refresh_token });
      await auth.signOut({ scope: 'local' });
    }
  } catch {
    // Best effort: the browser cookies below are cleared regardless.
  }
  // Clear both browser cookies on this same path.
  for (const name of [reviewCookie, refreshCookie]) jar.set(name, '', {
    httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax',
    path: cookiePath, maxAge: 0,
  });
}
