'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { mayChangeRating, reviewNote, reviewRating, reviewReason } from '@/lib/conversation-review/access';
import { currentReviewer, renewReviewer, signInReviewer, signOutReviewer } from '@/lib/conversation-review/auth';
import { createReviewNote, createReviewRating, createReviewReason, latestActivityMark } from '@/lib/conversation-review/store';

type State = { error?: string; saved?: boolean };
const login = z.object({
  email: z.string().trim().max(254).pipe(z.email()),
  password: z.string().min(1).max(256),
});

export async function logIn(_: State, form: FormData): Promise<State> {
  const parsed = login.safeParse({ email: form.get('email'), password: form.get('password') });
  if (!parsed.success) return { error: 'Revisá el correo y la contraseña.' };
  try {
    const result = await signInReviewer(parsed.data.email, parsed.data.password);
    if (result === 'unconfirmed') return { error: 'Confirmá tu correo con el enlace de Supabase antes de ingresar.' };
    if (!result) {
      return { error: 'No pudimos iniciar sesión. Revisá tus datos y que tu cuenta tenga acceso.' };
    }
  } catch {
    return { error: 'No pudimos conectar con el servicio de acceso. Probá de nuevo.' };
  }
  redirect('/revision');
}

export async function renewReviewSession() {
  return Boolean(await renewReviewer().catch(() => null));
}

// The access token lasts an hour. Try the refresh token once before calling the session expired.
const reviewerOrRenew = async () => await currentReviewer().catch(() => null) ?? await renewReviewer().catch(() => null);

// Cheap mark of the latest chat activity, polled by the open panel. No chat data.
export async function latestReviewActivity() {
  if (!await currentReviewer().catch(() => null)) return null;
  return latestActivityMark().catch(() => null);
}

export async function logOut() {
  await signOutReviewer();
  redirect('/revision');
}

export async function saveNote(_: State, form: FormData): Promise<State> {
  const member = await reviewerOrRenew();
  if (!member) return { error: 'Tu sesión caducó. Volvé a ingresar antes de guardar la nota.' };
  const parsed = reviewNote.safeParse({
    id: form.get('noteId'),
    conversationId: form.get('conversationId'),
    messageId: form.get('messageId') || null,
    body: form.get('body'),
  });
  if (!parsed.success) return { error: 'Escribí una nota de entre 1 y 2.000 caracteres.' };
  try {
    if (!await createReviewNote(parsed.data, member)) {
      return { error: 'La conversación o el mensaje ya no están disponibles.' };
    }
  } catch {
    return { error: 'No pudimos guardar la nota. Podés volver a intentar.' };
  }
  revalidatePath('/revision');
  return { saved: true };
}

export async function saveRating(_: State, form: FormData): Promise<State> {
  const member = await reviewerOrRenew();
  if (!member) return { error: 'Tu sesión caducó. Volvé a ingresar para valorar este chat.' };
  if (!mayChangeRating(member)) return { error: 'Sólo administración puede cambiar las etiquetas.' };
  const parsed = reviewRating.safeParse({
    id: form.get('ratingId'), conversationId: form.get('conversationId'), rating: form.get('rating'),
  });
  if (!parsed.success) return { error: 'Elegí una valoración válida.' };
  try {
    if (!await createReviewRating(parsed.data, member)) return { error: 'La conversación ya no está disponible.' };
  } catch {
    return { error: 'No pudimos guardar la valoración. Podés volver a intentar.' };
  }
  revalidatePath('/revision');
  return { saved: true };
}

// Any reviewer or admin can mark why a chat did not end in a sale. Ratings stay admin-only.
export async function saveReason(_: State, form: FormData): Promise<State> {
  const member = await reviewerOrRenew();
  if (!member) return { error: 'Tu sesión caducó. Volvé a ingresar para marcar el motivo.' };
  const parsed = reviewReason.safeParse({
    id: form.get('reasonId'), conversationId: form.get('conversationId'), reason: form.get('reason'),
    note: form.get('note') ?? '',
  });
  if (!parsed.success) return { error: 'Elegí un motivo válido. La nota admite hasta 200 caracteres.' };
  try {
    if (!await createReviewReason(parsed.data, member)) return { error: 'La conversación ya no está disponible.' };
  } catch {
    return { error: 'No pudimos guardar el motivo. Podés volver a intentar.' };
  }
  revalidatePath('/revision');
  return { saved: true };
}
