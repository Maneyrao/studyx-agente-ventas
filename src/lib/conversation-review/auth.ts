import { createClient } from '@supabase/supabase-js';
import { cookies } from 'next/headers';
import { reviewMemberFor } from './access';

export const reviewCookie = 'studyx_review_session';
const cookiePath = '/revision';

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

export async function signInReviewer(email: string, password: string) {
  const settings = config();
  if (!settings) return false;
  const { data, error } = await authClient(settings).signInWithPassword({ email, password });
  if (error?.code === 'email_not_confirmed') return 'unconfirmed' as const;
  const { user, session } = data;
  if (error || !session || !user || user.is_anonymous || !user.email_confirmed_at
    || !reviewMemberFor(user.id, settings.allowlist)) return false;
  (await cookies()).set(reviewCookie, session.access_token, {
    httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax',
    path: cookiePath, maxAge: Math.min(session.expires_in, 3600),
  });
  return true;
}

export async function signOutReviewer() {
  // No refresh token is retained. Clear the browser cookie on this same path.
  (await cookies()).set(reviewCookie, '', {
    httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax',
    path: cookiePath, maxAge: 0,
  });
}
