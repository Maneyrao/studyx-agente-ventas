'use client';

import { useActionState, useState, type ComponentProps } from 'react';
import type { ReviewRating, ReviewReason } from '@/lib/conversation-review/access';
import { logIn, saveNote, saveRating, saveReason } from './actions';
import { ratingLabel, reasonLabel } from './review-labels';
import styles from './revision.module.css';

export function LoginForm() {
  const [state, submit, pending] = useActionState(logIn, {});
  return (
    <form action={submit} className={styles.form}>
      <label>Correo <input name="email" type="email" autoComplete="username" required maxLength={254} /></label>
      <label>Contraseña <input name="password" type="password" autoComplete="current-password" required maxLength={256} /></label>
      {state.error && <p className={styles.error} role="alert">{state.error}</p>}
      <button className={styles.primary} disabled={pending}>{pending ? 'Ingresando…' : 'Ingresar'}</button>
    </form>
  );
}

export function NoteForm({ noteId, conversationId, messageId }: {
  noteId: string; conversationId: string; messageId?: string;
}) {
  const [body, setBody] = useState('');
  const [state, submit, pending] = useActionState(async (previous: { error?: string; saved?: boolean }, form: FormData) => {
    const result = await saveNote(previous, form);
    if (result.saved) setBody('');
    return result;
  }, {});
  return (
    <form action={submit} className={styles.form} id="anotar" data-review-write aria-busy={pending}>
      <input type="hidden" name="noteId" value={noteId} />
      <input type="hidden" name="conversationId" value={conversationId} />
      <input type="hidden" name="messageId" value={messageId ?? ''} />
      <label htmlFor="review-note">{messageId ? 'Nota sobre este mensaje' : 'Nueva nota interna'}</label>
      <textarea id="review-note" name="body" rows={3} maxLength={2000}
        placeholder="Qué hizo el bot y qué esperabas que hiciera…"
        value={body} onChange={(event) => setBody(event.target.value)} required />
      {state.error && <p className={styles.error} role="alert">{state.error}</p>}
      <button className={styles.primary} disabled={pending || !body.trim()}>{pending ? 'Guardando…' : 'Guardar nota'}</button>
      {state.saved && !pending && !body && <p className={styles.success} role="status">Nota guardada.</p>}
    </form>
  );
}

export function RatingForm({ ratingId, conversationId, rating }: {
  ratingId: string; conversationId: string; rating: ReviewRating | null;
}) {
  const [state, submit, pending] = useActionState(saveRating, {});
  return (
    <form action={submit} className={styles.ratingForm} aria-label="Valorar el comportamiento del bot" data-review-write aria-busy={pending}>
      <input type="hidden" name="ratingId" value={ratingId} />
      <input type="hidden" name="conversationId" value={conversationId} />
      <div className={styles.ratingOptions} role="group" aria-label="Valoración del bot">
        {(Object.keys(ratingLabel) as ReviewRating[]).map(value => (
          <button type="submit" key={value} name="rating" value={value} data-tone={value}
            aria-pressed={rating === value} disabled={pending || rating === value}>
            {ratingLabel[value]}
          </button>
        ))}
      </div>
      <div className={styles.ratingFoot}>
        {rating && <button type="submit" name="rating" value="unrated" className={styles.clearRating} disabled={pending}>Quitar valoración</button>}
        {(pending || state.saved) && <span className={styles.subtle} role="status">{pending ? 'Guardando…' : 'Valoración guardada.'}</span>}
      </div>
      {state.error && <p className={styles.error} role="alert">{state.error}</p>}
    </form>
  );
}

export function AutoSubmitSelect({ children, ...props }: ComponentProps<'select'>) {
  return <select {...props} onChange={event => event.currentTarget.form?.requestSubmit()}>{children}</select>;
}

export function ReasonForm({ reasonId, noteId, conversationId, reason, note }: {
  reasonId: string; noteId: string; conversationId: string; reason: ReviewReason | null; note: string | null;
}) {
  const [state, submit, pending] = useActionState(saveReason, {});
  const [noteState, submitNote, notePending] = useActionState(saveReason, {});
  return (
    <div className={styles.ratingForm}>
      <form action={submit} aria-label="Motivo de no-venta" data-review-write aria-busy={pending}>
        <input type="hidden" name="reasonId" value={reasonId} />
        <input type="hidden" name="conversationId" value={conversationId} />
        <div className={styles.ratingOptions} role="group" aria-label="Motivo de no-venta">
          {(Object.keys(reasonLabel) as ReviewReason[]).map(value => (
            <button type="submit" key={value} name="reason" value={value}
              aria-pressed={reason === value} disabled={pending || reason === value}>
              {reasonLabel[value]}
            </button>
          ))}
        </div>
        <div className={styles.ratingFoot}>
          {reason && <button type="submit" name="reason" value="sin_motivo" className={styles.clearRating} disabled={pending}>Quitar motivo</button>}
          {(pending || state.saved) && <span className={styles.subtle} role="status">{pending ? 'Guardando…' : 'Motivo guardado.'}</span>}
        </div>
        {state.error && <p className={styles.error} role="alert">{state.error}</p>}
      </form>
      {/* The note has its own form, so Enter in it never picks a reason. */}
      <form action={submitNote} className={styles.form} aria-label="Nota del motivo" data-review-write aria-busy={notePending}>
        <input type="hidden" name="reasonId" value={noteId} />
        <input type="hidden" name="conversationId" value={conversationId} />
        <input type="hidden" name="reason" value={reason ?? ''} />
        <fieldset disabled={!reason || notePending} style={{ border: 0, padding: 0, margin: 0 }}>
          <label className={styles.subtle}>Nota del motivo (opcional)
            <input name="note" defaultValue={note ?? ''} maxLength={200} /></label>
          <button className={styles.secondary}>Guardar nota del motivo</button>
        </fieldset>
        {(notePending || noteState.saved) && <span className={styles.subtle} role="status">{notePending ? 'Guardando…' : 'Nota guardada.'}</span>}
        {noteState.error && <p className={styles.error} role="alert">{noteState.error}</p>}
      </form>
    </div>
  );
}
