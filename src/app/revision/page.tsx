import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { Fragment } from 'react';
import {
  decodeReviewListCursor, encodeReviewListCursor, mayChangeRating, mayReadDiagnostics, outcomes, reviewId, type ReviewMember,
  type ReviewOutcome, type ReviewOutcomeDetail, type ReviewOutcomeFilter, type ReviewRating, type ReviewRatingFilter,
} from '@/lib/conversation-review/access';
import { currentReviewer, reviewEnabled } from '@/lib/conversation-review/auth';
import {
  getReviewConversation, listNotedMessageCounts, listReviewConversations, listReviewDiagnostics,
  listReviewMessages, listReviewNotes, nextUnratedConversation,
} from '@/lib/conversation-review/store';
import { logOut } from './actions';
import { AutoSubmitSelect, LoginForm, NoteForm, RatingForm, ReasonForm } from './forms';
import { deliveryLabel, diagnosticKind, diagnosticStatus, outcomeDetailLabel, outcomeLabel, ratingLabel } from './review-labels';
import { Icon, PanelRefresh, ReviewLink, ReviewShortcuts, ThreadBody } from './ui';
import styles from './revision.module.css';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = {
  title: 'StudyX · Revisión de conversaciones',
  robots: { index: false, follow: false },
  referrer: 'strict-origin',
};

const arg = (value: string | string[] | undefined) => typeof value === 'string' ? value : undefined;
const uuid = (value: string | string[] | undefined) => {
  const parsed = reviewId.safeParse(arg(value));
  return parsed.success ? parsed.data : undefined;
};
const channelName: Record<string, string> = { whatsapp: 'WhatsApp', telegram: 'Telegram', voice: 'Voz' };
const stateName: Record<string, string> = { open: 'Abierta', closed: 'Cerrada' };
const date = new Intl.DateTimeFormat('es-AR', {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  timeZone: 'America/Argentina/Buenos_Aires',
});
const day = new Intl.DateTimeFormat('es-AR', { day: 'numeric', month: 'short', timeZone: 'America/Argentina/Buenos_Aires' });
const hour = new Intl.DateTimeFormat('es-AR', {
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'America/Argentina/Buenos_Aires',
});
const messageDay = new Intl.DateTimeFormat('es-AR', {
  weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'America/Argentina/Buenos_Aires',
});
const formatDate = (s: string) => date.format(new Date(s));

function href(params: Record<string, string | undefined>, fragment = '') {
  const result = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) result.set(key, value);
  return `/revision${result.size ? `?${result}` : ''}${fragment}`;
}

function ConversationBadges({ rating, outcome, detail }: {
  rating: ReviewRating | null; outcome: ReviewOutcome; detail: ReviewOutcomeDetail | null;
}) {
  return (
    <span className={styles.badgeRow}>
      <span className={styles.ratingBadge} data-tone={rating ?? 'unrated'}>
        {rating ? ratingLabel[rating] : 'Sin evaluar'}
      </span>
      <span className={styles.saleBadge} data-sale={outcome} title={detail ? outcomeDetailLabel[detail] : undefined}>
        {outcomeLabel[outcome]}
      </span>
    </span>
  );
}

function Header({ member }: { member?: ReviewMember }) {
  return (
    <header className={styles.masthead}>
      <div className={styles.brand}>
        <span className={styles.mark} aria-hidden="true"><Icon name="bubble" size={20} /></span>
        <div><strong>StudyX</strong><span>Espacio de revisión</span></div>
      </div>
      {member && <div className={styles.account}>
        <PanelRefresh />
        <div><strong>{member.name}</strong><span>{member.role === 'admin' ? 'Administración' : 'Revisión'}</span></div>
        <form action={logOut}><button className={styles.secondary}><Icon name="logout" size={16} />Salir</button></form>
      </div>}
    </header>
  );
}

export default async function ReviewPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const member = await currentReviewer().catch(() => null);
  if (!member) {
    return (
      <div className={styles.root} lang="es-AR">
        <Header />
        <main className={styles.signIn}>
          <div className={styles.signInIntro}>
            <span className={styles.signInIcon}><Icon name="inbox" size={23} /></span>
            <h1>La bandeja de StudyX</h1>
            <p>Volvé a cada conversación de Emma, revisá cómo atendió y dejá una nota para el equipo.</p>
          </div>
          <div className={styles.signInCard}>
            <p className={styles.eyebrow}>Acceso privado</p>
            <h2>Ingresá al panel</h2>
            {reviewEnabled() ? <LoginForm /> : <p>El panel todavía no está habilitado en este entorno.</p>}
          </div>
        </main>
      </div>
    );
  }

  const params = await searchParams;
  const search = arg(params.q)?.trim().slice(0, 80) ?? '';
  const statusParam = arg(params.estado);
  const status = statusParam === 'open' || statusParam === 'closed' ? statusParam : '';
  // Old links used `venta`: paid is now the Compró result, pending has no result filter.
  const outcomeParam = arg(params.resultado) ?? (arg(params.venta) === 'paid' ? 'compro' : undefined);
  const outcome: ReviewOutcomeFilter = outcomes.find(value => value === outcomeParam) ?? '';
  const ratingParam = arg(params.valoracion);
  const ratingFilter: ReviewRatingFilter = ratingParam === 'sin' || ratingParam === 'negative'
    || ratingParam === 'positive' || ratingParam === 'neutral' ? ratingParam : '';
  const listCursor = decodeReviewListCursor(arg(params.despues));
  const selectedId = uuid(params.chat);
  const filters = { q: search, estado: status, resultado: outcome, valoracion: ratingFilter };
  const listParams = { ...filters, despues: listCursor && encodeReviewListCursor(listCursor) };
  const [index, selected] = await Promise.all([
    listReviewConversations(search, status, outcome, ratingFilter, listCursor),
    selectedId ? getReviewConversation(selectedId) : null,
  ]);
  // Keep the open chat pinned during refresh, even if a different chat moves to the top.
  if (!selectedId && index.rows[0]) {
    redirect(href({ ...listParams, chat: index.rows[0].id, panel: 'bandeja',
      diagnostico: arg(params.diagnostico) === '1' ? '1' : undefined }));
  }
  const active = selected;
  const chatParams = { ...listParams, chat: active?.id };
  const focus = uuid(params.mensaje);
  const olderMessages = uuid(params.anteriores);
  const olderNotes = uuid(params.notas);
  const showDiagnostics = mayReadDiagnostics(member) && arg(params.diagnostico) === '1';
  const [messages, notes, diagnostics, nextUnrated] = active ? await Promise.all([
    listReviewMessages(active.id, focus ?? olderMessages, Boolean(focus)),
    listReviewNotes(active.id, olderNotes),
    showDiagnostics ? listReviewDiagnostics(active.id, member) : [],
    nextUnratedConversation({ at: active.last_turn_at, id: active.id }, search, status, outcome),
  ]) : [null, null, [], null];
  const notedCounts = active && messages ? await listNotedMessageCounts(active.id, messages.rows.map(row => row.id)) : {};
  const rowHrefs = index.rows.map(row => href({ ...listParams, chat: row.id }));
  const rowIndex = index.rows.findIndex(row => row.id === active?.id);
  const noteMessage = uuid(params.anotar);
  const attachment = messages?.rows.find(message => message.id === noteMessage);
  const noteId = randomUUID();
  const panel = arg(params.panel);
  const mobileView = !active || panel === 'bandeja' ? 'inbox' : panel === 'notas' || attachment ? 'notes' : 'thread';
  const chronological = [...messages?.rows ?? []].reverse();

  return (
    <div className={styles.root} lang="es-AR">
      <Header member={member} />
      <main className={styles.main}>
        <div className={styles.pageTitle}>
          <div><p className={styles.eyebrow}>Control de calidad</p>
            <h1>Conversaciones</h1>
            <p>Revisá los chats de Emma, las compras y las observaciones del equipo.</p></div>
          <span className={styles.connected}><span aria-hidden="true" />Historial de StudyX</span>
        </div>
        <div className={styles.workbench} data-view={mobileView}>
          <aside className={styles.inbox} aria-label="Lista de conversaciones">
            <div className={styles.paneTitle}><Icon name="inbox" size={17} /><h2>Bandeja</h2></div>
            <form className={styles.search} method="get" action="/revision" data-review-search>
              {ratingFilter && <input type="hidden" name="valoracion" value={ratingFilter} />}
              <label htmlFor="review-search">Buscar conversaciones</label>
              <div><input key={search} id="review-search" name="q" defaultValue={search} maxLength={80} placeholder="Nombre o últimos 4 del teléfono" />
                <button className={styles.secondary} aria-label="Buscar"><Icon name="search" size={17} /></button></div>
              <label className={styles.chatStatus}>Estado del chat
                <AutoSubmitSelect key={status} name="estado" defaultValue={status}>
                  <option value="">Cualquiera</option>
                  <option value="open">Abiertas</option>
                  <option value="closed">Cerradas</option>
                </AutoSubmitSelect>
              </label>
              <label className={styles.chatStatus}>Resultado
                <AutoSubmitSelect key={outcome} name="resultado" defaultValue={outcome}>
                  <option value="">Todos</option>
                  {outcomes.map(value => <option key={value} value={value}>{outcomeLabel[value]}</option>)}
                </AutoSubmitSelect>
              </label>
            </form>
            <nav className={styles.filters} aria-label="Valoración del bot">
              {([['sin', 'Sin evaluar'], ['negative', 'Negativo'], ['', 'Todas']] as const).map(([value, label]) =>
                <ReviewLink key={label} href={href({ ...filters, valoracion: value })} aria-current={ratingFilter === value ? 'true' : undefined}>{label}</ReviewLink>)}
            </nav>
            {index.rows.length ? <ul className={styles.conversations}>{index.rows.map(row => (
              <li key={row.id}><ReviewLink href={href({ ...listParams, chat: row.id })}
                aria-current={active?.id === row.id ? 'page' : undefined}>
                <span className={styles.contactMark} aria-hidden="true">{row.contact_name?.trim().charAt(0).toUpperCase() || '#'}</span>
                <span className={styles.rowPerson}><strong>{row.contact_name || 'Contacto sin nombre'}</strong>
                  <small>{channelName[row.channel] ?? row.channel} · ••{row.phone_suffix}</small>
                  <ConversationBadges rating={row.rating} outcome={row.outcome} detail={row.outcome_detail} />
                </span>
                <time dateTime={new Date(row.last_turn_at).toISOString()}>
                  <span>{day.format(new Date(row.last_turn_at))}</span>
                  <span>{hour.format(new Date(row.last_turn_at))}</span>
                </time>
              </ReviewLink></li>
            ))}</ul> : <p className={styles.empty}>No hay conversaciones para esta búsqueda.</p>}
            <nav className={styles.pager} aria-label="Páginas de conversaciones">
              {listCursor && <ReviewLink href={href(filters)}>Volver al inicio</ReviewLink>}
              {index.next && <ReviewLink href={href({ ...listParams, despues: index.next })}>Más conversaciones <Icon name="arrow" size={14} /></ReviewLink>}
            </nav>
            <p className={styles.shortcutHint}>Atajos: j/k chats · n nota · 1/2/3 valorar</p>
            <ReviewShortcuts hrefs={rowHrefs} index={rowIndex} />
          </aside>
          {!active ? <section className={styles.thread}>
            <p className={styles.empty}>{selectedId ? 'Esta conversación no está disponible.' : 'No hay una conversación para mostrar.'}</p>
          </section> : <>
            <section className={styles.thread} aria-label="Historial del chat" key={active.id}>
              <div className={styles.threadHead}>
                <nav className={styles.paneNav} aria-label="Vistas de la conversación">
                  <ReviewLink href={href(listParams)}><Icon name="back" size={16} /> Bandeja</ReviewLink>
                  <ReviewLink href={href({ ...chatParams, panel: 'notas' }, '#notas')}><Icon name="note" size={16} /> Notas</ReviewLink>
                </nav>
                <p className={styles.eyebrow}>{channelName[active.channel] ?? active.channel} · {stateName[active.status] ?? active.status}</p>
                <h2>{active.contact_name || 'Contacto sin nombre'}</h2>
                <p>Terminación ••{active.phone_suffix}</p>
                <ConversationBadges rating={active.rating} outcome={active.outcome} detail={active.outcome_detail} />
                {nextUnrated && <ReviewLink className={styles.nextUnrated} href={href({ ...filters, chat: nextUnrated })}>
                  Siguiente sin evaluar <Icon name="arrow" size={14} /></ReviewLink>}
              </div>
              <ThreadBody key={`${active.id}:${olderMessages ?? ''}:${focus ?? ''}`} anchor={focus} latest={!olderMessages}
                latestId={messages?.rows[0]?.id}>
              <div className={styles.threadLinks}>
                <ReviewLink className={styles.notesShortcut} href={href({ ...chatParams, panel: 'notas' }, '#notas')}>Ir a las notas ↓</ReviewLink>
                {(olderMessages || focus) && <a href={href(chatParams)}>Mensajes recientes</a>}
                {messages?.next && <a href={href({ ...chatParams, anteriores: messages.next })}>Ver mensajes anteriores</a>}
              </div>
              {chronological.length ? <ol className={styles.messages}>{chronological.map((message, i) => {
                const label = messageDay.format(new Date(message.occurred_at));
                const prior = i > 0 ? messageDay.format(new Date(chronological[i - 1].occurred_at)) : '';
                return <Fragment key={message.id}>
                {prior !== label && <li className={styles.dateDivider}><span>{label}</span></li>}
                <li key={message.id} id={`mensaje-${message.id}`}
                  className={`${styles.message} ${message.direction === 'outbound' ? styles.outbound : ''} ${attachment?.id === message.id || focus === message.id ? styles.highlight : ''}`}>
                  <div className={styles.messageMeta}><strong>{message.direction === 'outbound' ? 'Emma' : 'Contacto'}</strong>
                    <time dateTime={new Date(message.occurred_at).toISOString()}>{formatDate(message.occurred_at)}</time></div>
                  <p>{message.content}</p>
                  <div className={styles.messageFoot}>
                    {notedCounts[message.id] && <ReviewLink className={styles.noteBadge} href={href({ ...chatParams, panel: 'notas' }, '#notas')}>
                      {notedCounts[message.id]} {notedCounts[message.id] === 1 ? 'nota' : 'notas'}</ReviewLink>}
                    {message.direction === 'outbound' && <small className={deliveryLabel(message.delivery_state).failed ? styles.deliveryFailed : undefined}>
                      {deliveryLabel(message.delivery_state).text}</small>}
                    <ReviewLink href={href({ ...chatParams, anteriores: olderMessages, mensaje: focus, anotar: message.id, panel: 'notas' }, '#anotar')}>Anotar</ReviewLink>
                  </div>
                </li>
              </Fragment>;
              })}</ol> : <p className={styles.empty}>No hay mensajes en esta página del chat.</p>}
              </ThreadBody>
            </section>
            <aside className={styles.notebook} id="notas" aria-label="Notas del equipo">
              <nav className={styles.noteNav} aria-label="Volver a la conversación">
                <ReviewLink href={href(chatParams)}><Icon name="back" size={16} /> Volver al chat</ReviewLink>
              </nav>
              <div className={styles.paneTitle}><Icon name="note" size={17} /><h2>Revisión interna</h2></div>
              <section className={styles.outcomePanel} aria-labelledby="review-outcome-title">
                <h2 id="review-outcome-title">Resultado</h2>
                <ConversationBadges rating={null} outcome={active.outcome} detail={active.outcome_detail} />
                {active.outcome_detail && <p className={styles.subtle}>{outcomeDetailLabel[active.outcome_detail]}.</p>}
                <div className={styles.outcomeFlags}>
                  {active.had_call && <span className={styles.saleBadge} data-sale="cerrada">Tuvo llamada</span>}
                  {active.human_review && <span className={styles.saleBadge} data-sale="sin_respuesta">Revisión humana</span>}
                </div>
                {active.outcome !== 'compro' && <>
                  {active.reason_by && active.reason_at && <p className={styles.subtle}>
                    Último motivo de {active.reason_by} · {formatDate(active.reason_at)}
                  </p>}
                  <ReasonForm key={`${active.id}:${active.outcome_reason ?? ''}:${active.reason_note ?? ''}`}
                    reasonId={randomUUID()} noteId={randomUUID()}
                    conversationId={active.id} reason={active.outcome_reason} note={active.reason_note} />
                </>}
              </section>
              <section className={styles.ratingPanel} aria-labelledby="review-rating-title">
                <h2 id="review-rating-title">Valoración del bot</h2>
                {active.rated_by && active.rated_at ? <p className={styles.subtle}>
                  Última valoración de {active.rated_by} · {formatDate(active.rated_at)}
                </p> : <p className={styles.subtle}>Cómo se comportó el bot en este chat.</p>}
                {mayChangeRating(member)
                  ? <RatingForm ratingId={randomUUID()} conversationId={active.id} rating={active.rating} />
                  : <span className={styles.ratingBadge} data-tone={active.rating ?? 'unrated'}>
                    {active.rating ? ratingLabel[active.rating] : 'Sin evaluar'}
                  </span>}
              </section>
              <h2>Notas de revisión</h2>
              <p className={styles.subtle}>El cliente y el bot no pueden ver estas notas.</p>
              {attachment && <p className={styles.attachment}>Mensaje del {formatDate(attachment.occurred_at)} · <ReviewLink href={href({ ...chatParams, anteriores: olderMessages, mensaje: focus, panel: 'notas' }, '#anotar')}>Quitar vínculo</ReviewLink></p>}
              <NoteForm key={`${active.id}:${attachment?.id ?? ''}`} noteId={noteId}
                conversationId={active.id} messageId={attachment?.id} />
              <ul className={styles.notes}>{notes?.rows.map(note => <li key={note.id}>
                <div className={styles.messageMeta}><strong>{note.author_name}</strong>
                  <time dateTime={new Date(note.created_at).toISOString()}>{formatDate(note.created_at)}</time></div>
                <p>{note.body}</p>
                {note.message_id && <a href={href({ ...chatParams, mensaje: note.message_id }, `#mensaje-${note.message_id}`)}>Ver mensaje anotado ↗</a>}
              </li>)}</ul>
              {!notes?.rows.length && <p className={styles.subtle}>Todavía no hay notas en este chat.</p>}
              {olderNotes && <ReviewLink href={href({ ...chatParams, panel: 'notas' }, '#notas')}>Últimas notas</ReviewLink>}
              {notes?.next && <ReviewLink href={href({ ...chatParams, notas: notes.next, panel: 'notas' }, '#notas')}>Notas anteriores →</ReviewLink>}
              {mayReadDiagnostics(member) && <section className={styles.diagnostics} id="diagnostico">
                <h3>Diagnóstico</h3>
                <ReviewLink href={href({ ...chatParams, panel: 'notas', diagnostico: showDiagnostics ? undefined : '1' }, '#diagnostico')}>
                  {showDiagnostics ? 'Ocultar actividad' : 'Ver entregas y llamadas'}
                </ReviewLink>
                {showDiagnostics && (diagnostics.length ? <ul>{diagnostics.map(event => <li key={event.id}>
                  <time dateTime={new Date(event.occurred_at).toISOString()}>{formatDate(event.occurred_at)}</time>
                  <strong>{diagnosticKind(event.kind)} · {diagnosticStatus(event.status)}</strong>
                  {event.error_code && <code>{event.error_code}</code>}
                </li>)}</ul> : <p className={styles.subtle}>No hay actividad registrada.</p>)}
              </section>}
            </aside>
          </>}
        </div>
      </main>
    </div>
  );
}
