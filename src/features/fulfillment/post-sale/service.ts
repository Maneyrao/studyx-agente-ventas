import { pilotDeployment } from '@/features/messaging/domain/pilot-7602';
import { ownsPrivate7602Operation } from '@/features/messaging/adapters/pilot-7602-ownership';
import { laneOn, SYSTEM_JOB_LEASE_LOST } from '@/features/messaging/domain/whatsapp-system-lane';
import { isPilotPaymentEffectAllowed, isPilotScopeConfigInvalid, quarantinePilotEffectQueue } from '@/features/messaging/adapters/postgres-whatsapp-pilot-policy';
import { resolveOwnedWhatsAppRoute } from '@/features/messaging/adapters/whatsapp-owned-outbound';
import { fallbackPostSaleNarrative } from '@/shared/conversation/post-sale-instructions';
import { generatePostSaleNarrative } from './narrative';
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { z } from 'zod';
import { sql as defaultDb } from '@/lib/db/orchestrator';
import { loadBotpressManagedMessagingConfig } from '@/lib/config';
import { createManagedOutboundSender, type ManagedOutboundSender } from '@/features/messaging/adapters/managed-outbound';
import {
  buildAuthorizedEgress,
  protectedFactsInContentV1,
  verifyAuthorizedEgress,
} from '@/features/orchestration/domain/egress-guard';
import { runEnrollmentWorker } from '../central-carga/worker';
import { logger } from '@/lib/observability/structured-log';
import type { WhatsAppSystemJob, WhatsAppSystemSettlement } from '@/features/messaging/ports/whatsapp-inbox-jobs';
import type { SendOutcome } from '@/features/messaging/domain/delivery-outcome';
import { auditLog } from '@/lib/audit/logger';
import { sha256Hex } from '@/lib/idempotency/canonical-json';
import { backendReleaseSha } from '@/lib/services/turn-evidence.service';
import { assertsModelCredentialValueV1, assertsRequiredPasswordChangeV1, assertsUnverifiedPostSaleAccessV1 } from '@/shared/conversation/post-sale-facts';

import { loadAccessTemplateConfig, renderAccessTemplate, type AccessTemplateConfig } from './access-template';
import { loadDeploymentLine } from '@/features/messaging/domain/deployment-line';
export type NotificationKind = 'payment_received' | 'access_ready' | 'access_delayed';
interface Source {
  id: string; payment_id: string; kind: NotificationKind; status: string; claim_token: string | null;
  dispatch_attempts: number; lease_until: Date | null; created_at: Date; workspace_id: string; contact_id: string;
  conversation_id: string; botpress_conversation_id: string | null; claimed_owner: 'meta' | 'botpress' | null; claimed_route_revision: number | null; prepared_narrative: z.infer<typeof NarrativeSchema> | null; academy_name: string;
  offering_name: string; registration_email: string; registration_name: string;
  enrollment_status: string | null; student_was_created: boolean | null;
  login_email: string | null; login_url: string | null;
  bonus_offerings: Array<{ code: string; display_name: string; position: number }>;
  verified_bonus_enrollments: Array<{ offering_code: string; enrollment_status: string; position: number }>;
  known_offering_names: string[];
}
export interface PostSaleConfig { enabled: boolean; environment: 'test' | 'live'; paidAfter: Date; accessTemplate?: AccessTemplateConfig }
export interface Deps { db?: postgres.Sql; config?: PostSaleConfig; sender?: ManagedOutboundSender; fetchImpl?: typeof fetch; generateNarrative?: typeof generatePostSaleNarrative;
  /** Checked before each notification; false stops the batch (the rest stays pending for the next run). */
  hasBudget?: () => boolean }
export function loadPostSaleConfig(): PostSaleConfig {
  const enabled = process.env.POST_SALE_ENABLED === 'true';
  const environment = process.env.PAYMENT_LINK_ENVIRONMENT;
  const cutoff = process.env.CENTRAL_CARGA_ENROLL_PAID_AFTER;
  if (enabled && (!['test', 'live'].includes(environment ?? '') || !cutoff || !Number.isFinite(Date.parse(cutoff)))) {
    throw new Error('POST_SALE_CONFIG_INVALID');
  }
  return { enabled, environment: environment === 'test' ? 'test' : 'live', paidAfter: new Date(cutoff ?? '2100-01-01'), accessTemplate: enabled ? loadAccessTemplateConfig() : undefined };
}
async function sources(db: postgres.Sql, config: PostSaleConfig, id?: string, paymentId?: string, includeQueued = false) {
  // Another line's notification is never selected, so it cannot be attempted, held or dead-lettered here.
  const line = loadDeploymentLine();
  return db<Source[]>`
    SELECT n.*, p.workspace_id, p.contact_id, p.source_conversation_id AS conversation_id,
      t.metadata->>'botpress_conversation_id' AS botpress_conversation_id,
      w.display_name AS academy_name, COALESCE(e.offering_display_name_snapshot,o.display_name) AS offering_name,
      COALESCE(p.registration_email, c.email) AS registration_email,
      COALESCE(p.registration_name, c.name) AS registration_name,
      e.enrollment_status, e.student_was_created, e.login_email, e.login_url,
      ARRAY(SELECT known.display_name FROM offerings known WHERE known.workspace_id=p.workspace_id) AS known_offering_names,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'code', bonus.offering_code_snapshot,
          'display_name', bonus.offering_display_name_snapshot,
          'position', bonus.position
        ) ORDER BY bonus.position)
        FROM payment_bonus_offerings bonus WHERE bonus.payment_id = p.id
      ), '[]'::jsonb) AS bonus_offerings,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'offering_code', verified.offering_code,
          'enrollment_status', verified.enrollment_status,
          'position', verified.position
        ) ORDER BY verified.position)
        FROM central_bonus_enrollment_items verified WHERE verified.payment_id = p.id
      ), '[]'::jsonb) AS verified_bonus_enrollments
    FROM post_sale_notifications n JOIN payments p ON p.id = n.payment_id
    JOIN contacts c ON c.id = p.contact_id JOIN workspaces w ON w.id = p.workspace_id
    JOIN workspace_contacts wc ON wc.workspace_id = p.workspace_id AND wc.contact_id = p.contact_id
    JOIN offerings o ON o.id = p.offering_id AND o.workspace_id = p.workspace_id
    JOIN conversations v ON v.id = p.source_conversation_id AND v.contact_id = p.contact_id
    JOIN channel_threads t ON t.id = v.channel_thread_id AND t.contact_id = p.contact_id
    LEFT JOIN central_enrollments e ON e.payment_id = p.id
    WHERE n.pilot_quarantined_at IS NULL AND studyx_private.whatsapp_line_owns(p.workspace_id,p.contact_id,v.id,${line.phoneNumberId}::text,${line.ownsLegacyRoutes}::boolean) AND p.status = 'paid' AND p.paid_at >= ${config.paidAfter} AND p.environment = ${config.environment}
      AND p.provider IN ('stripe','zelle') AND p.plan_code IS NOT NULL AND c.deleted_at IS NULL
      AND (n.status IN ('pending', 'dispatched', 'processing') OR (${includeQueued} AND n.status = 'queued'))
      AND (${id ?? null}::uuid IS NOT NULL OR (n.available_at <= now() AND (n.lease_until IS NULL OR n.lease_until <= now())))
      AND (n.kind <> 'access_delayed' OR e.payment_id IS NULL OR e.enrollment_status='processing' OR EXISTS (
        SELECT 1 FROM payment_bonus_offerings pending WHERE pending.payment_id=p.id
          AND NOT EXISTS (SELECT 1 FROM central_bonus_enrollment_items active
            WHERE active.payment_id=p.id AND active.offering_code=pending.offering_code_snapshot
              AND active.position=pending.position AND active.enrollment_status IN ('active','already_enrolled'))
      ))
      AND t.unusable_at IS NULL
      AND (${id ?? null}::uuid IS NULL OR n.id = ${id ?? null}::uuid)
      AND (${paymentId ?? null}::uuid IS NULL OR p.id = ${paymentId ?? null}::uuid)
      AND (n.kind = 'payment_received' OR EXISTS (SELECT 1 FROM post_sale_notifications prior
        WHERE prior.payment_id = p.id AND prior.kind = 'payment_received'
          AND prior.status IN ('sent', 'cancelled')))
    ORDER BY n.created_at LIMIT 20
  `;
}

function notificationRoute(db: postgres.Sql, source: Source) {
  return resolveOwnedWhatsAppRoute(db, { workspaceId: source.workspace_id, contactId: source.contact_id,
    conversationId: source.conversation_id, text: '', authorizedEgress: null, idempotencyKey: `post-sale:${source.payment_id}:${source.kind}`, purpose: 'transactional' }, 'post_sale');
}
async function notificationOwnerMatches(db: postgres.Sql, source: Source, owner: 'meta' | 'botpress') {
  const route = await notificationRoute(db, source);
  if (route === 'hold') return false;
  if (!route) return owner === 'botpress' && source.claimed_owner == null;
  return route.owner === owner && source.claimed_owner === owner
    && route.revision === Number(source.claimed_route_revision)
    && (owner !== 'meta' || process.env.STUDYX_WHATSAPP_DIRECT_ENABLED === 'true');
}
async function notificationClaimContext(db: postgres.Sql, source: Source, token: string, config: PostSaleConfig) {
  const history = usesAccessTemplate(source) ? [] : await db<Array<{direction:string;content:string}>>`
    SELECT direction, content FROM messages WHERE conversation_id = ${source.conversation_id}::uuid
      AND COALESCE(metadata->>'idempotency_key','') NOT LIKE 'post-sale:%:access_%'
    ORDER BY created_at DESC LIMIT 6`;
  return { claimed: true as const, claim_token: token, kind: source.kind,
    delivery_mode: usesAccessTemplate(source) ? 'access_template' as const : 'agent_narrative' as const,
    academy_name: source.academy_name, offering_name: source.offering_name,
    customer_first_name: source.registration_name?.split(' ')[0] ?? '',
    existing_user: source.student_was_created === false, new_user: source.student_was_created === true,
    history: history.reverse().map(message => ({...message, content: message.content.split(accessConfig(config).initialPassword).join('[REDACTED]')})) };
}
/** Consume the same verified notification without an HTTP event or a Botpress identity. */
export async function consumeDirectNotification(id: string, deps: Deps = {}) {
  const config = deps.config ?? loadPostSaleConfig();
  if (!config.enabled) return { outcome: 'disabled' };
  const db = deps.db ?? defaultDb;
  const [source] = await sources(db, config, id);
  if (!source || !validateNotificationSource(source) || !await notificationOwnerMatches(db, source, 'meta')) return { outcome: 'not_authorized' };
  const composedAt = new Date();
  const token = randomUUID();
  const [claimed] = await db`UPDATE post_sale_notifications SET status='processing',claim_token=${token}::uuid,
    lease_until=now()+interval '120 seconds' WHERE pilot_quarantined_at IS NULL AND id=${id}::uuid AND status='dispatched'
      AND claim_token=${source.claim_token}::uuid AND lease_until>now() RETURNING id`;
  if (!claimed) return { outcome: 'claim_lost' };
  try {
    let narrative = source.prepared_narrative ?? undefined;
    if (!usesAccessTemplate(source) && !narrative) {
      const context = await notificationClaimContext(db, source, token, config);
      const generate = deps.generateNarrative ?? generatePostSaleNarrative;
      let generated = await generate(context, id);
      const prepare = (candidate: unknown) => {
        const parsed = NarrativeSchema.parse(candidate);
        const text = assemblePostSaleMessage(source, parsed, accessConfig(config));
        if (!verifyAuthorizedEgress({content:text,manifest:buildAuthorizedEgress({content:text,authorized_urls:[],protected_facts:[]})}).ok) {
          throw new Error('POST_SALE_EGRESS_INVALID');
        }
        return parsed;
      };
      try { narrative = prepare(generated.narrative); }
      catch (error) {
        if (!generated.usedFallback) {
          generated = await generate(context, id, error instanceof Error ? error.message : 'POST_SALE_CONTENT_INVALID', generated.narrative);
        }
        try { narrative = prepare(generated.narrative); }
        catch { narrative = prepare(fallbackPostSaleNarrative(context)); }
      }
      // Persist only validated prose. Credentials never enter this record.
      await db`UPDATE post_sale_notifications SET prepared_narrative=${db.json(narrative)}
        WHERE pilot_quarantined_at IS NULL AND id=${id}::uuid AND status='processing' AND claim_token=${token}::uuid`;
    }
    if (laneEnabled()) return await queueNotification(db, source, token, composedAt);
    return await deliverNotification(id, { claim_token: token, narrative }, deps);
  } catch {
    await releaseNotification(id, token, deps);
    return { outcome: 'released' };
  }
}

/**
 * A verified enrollment result contains the payment acknowledgement already.
 * If it arrives before the first notification has begun an external send, keep
 * only the newest useful state. `ambiguous` is deliberately excluded because
 * that row may already have reached WhatsApp and can no longer be superseded
 * safely.
 */
async function supersedePostSalePredecessors(
  db: postgres.Sql,
  scope: { paymentId?: string; notificationId?: string } = {},
) {
  await db`
    WITH target_payment AS (
      SELECT payment_id
      FROM post_sale_notifications
      WHERE (${scope.notificationId ?? null}::uuid IS NOT NULL AND id = ${scope.notificationId ?? null}::uuid)
        OR (${scope.notificationId ?? null}::uuid IS NULL AND ${scope.paymentId ?? null}::uuid IS NULL)
      UNION
      SELECT ${scope.paymentId ?? null}::uuid
      WHERE ${scope.paymentId ?? null}::uuid IS NOT NULL
    )
    UPDATE post_sale_notifications stale
    SET status = 'cancelled', lease_until = NULL, claim_token = NULL,
      last_error_code = 'SUPERSEDED_BY_FULFILLMENT_STATE'
    WHERE stale.payment_id IN (SELECT payment_id FROM target_payment)
      AND stale.status IN ('pending', 'dispatched', 'processing', 'queued')
      AND (
        (stale.kind = 'payment_received' AND EXISTS (
          SELECT 1 FROM post_sale_notifications newer
          WHERE newer.payment_id = stale.payment_id
            AND newer.kind IN ('access_ready', 'access_delayed')
            AND newer.status NOT IN ('cancelled', 'dead_letter')
        ))
        OR
        (stale.kind = 'access_delayed' AND EXISTS (
          SELECT 1 FROM post_sale_notifications newer
          WHERE newer.payment_id = stale.payment_id
            AND newer.kind = 'access_ready'
            AND newer.status NOT IN ('cancelled', 'dead_letter')
        ))
      )
  `;
}
type BonusEvidence = {
  bonus_offerings?: ReadonlyArray<{ code: string; display_name: string; position: number }>;
  verified_bonus_enrollments?: ReadonlyArray<{ offering_code: string; enrollment_status: string; position: number }>;
};

function hasCompleteBonusEvidence(source: BonusEvidence): boolean {
  const expected = source.bonus_offerings ?? [];
  const verified = source.verified_bonus_enrollments ?? [];
  if (expected.length === 0) return verified.length === 0;
  return verified.length === expected.length && expected.every((bonus, index) => {
    const item = verified[index];
    return item?.offering_code === bonus.code
      && item.position === bonus.position
      && ['active', 'already_enrolled'].includes(item.enrollment_status);
  });
}

function hasVerifiedAccess(source: Pick<Source, 'enrollment_status'> & BonusEvidence): boolean {
  return ['active', 'already_enrolled'].includes(source.enrollment_status ?? '')
    || (source.bonus_offerings ?? []).some(bonus => (source.verified_bonus_enrollments ?? []).some(item =>
      item.offering_code === bonus.code && item.position === bonus.position
      && ['active', 'already_enrolled'].includes(item.enrollment_status)));
}

function usesAccessTemplate(source: Pick<Source, 'kind' | 'enrollment_status'> & BonusEvidence): boolean {
  return source.kind === 'access_ready' || (source.kind === 'access_delayed' && hasVerifiedAccess(source));
}

function accessConfig(config: PostSaleConfig): AccessTemplateConfig {
  return config.accessTemplate ?? loadAccessTemplateConfig();
}

export function validateNotificationSource(
  source: Pick<Source, 'kind' | 'enrollment_status' | 'login_email' | 'registration_email'> & BonusEvidence,
): boolean {
  if (!usesAccessTemplate(source)) return true;
  return (source.kind !== 'access_ready' || ['active', 'already_enrolled'].includes(source.enrollment_status ?? ''))
    && !!source.login_email
    && source.login_email.trim().toLowerCase() === source.registration_email?.trim().toLowerCase()
    && (source.kind !== 'access_ready' || hasCompleteBonusEvidence(source));
}
export async function dispatchNotifications(paymentId?: string, deps: Deps = {}) {
  const config = deps.config ?? loadPostSaleConfig();
  if (!config.enabled) return { dispatched: 0 };
  accessConfig(config);
  const db = deps.db ?? defaultDb;
  const managed = loadBotpressManagedMessagingConfig();
  const fetchImpl = deps.fetchImpl ?? fetch;
  // C-01: broken pilot scope config -> notices stay pending (nothing is quarantined, claimed or sent).
  if (isPilotScopeConfigInvalid()) return { dispatched: 0 };
  if (pilotDeployment() && (!paymentId || !await ownsPrivate7602Operation(db,paymentId,'payment'))) return { dispatched:0 };
  await quarantinePilotEffectQueue(db,'post_sale');
  await supersedePostSalePredecessors(db, { paymentId });
  // Regardless of the writer flag: rows queued before the flag went off must still be reclaimed.
  if (!pilotDeployment()) await db`SELECT studyx_private.post_sale_lane_reclaim()`;
  let dispatched = 0;
  for (const source of await sources(db, config, undefined, paymentId)) {
    if (deps.hasBudget && !deps.hasBudget()) break;
    const route = await notificationRoute(db, source);
    if (route === 'hold' || route?.owner === 'paused' || (route?.owner === 'meta' && process.env.STUDYX_WHATSAPP_DIRECT_ENABLED !== 'true')) continue;
    const direct = route?.owner === 'meta';
    if (!direct && (!managed || !source.botpress_conversation_id)) continue;
    if (!validateNotificationSource(source)) {
      await db`UPDATE post_sale_notifications SET status = 'dead_letter', last_error_code = 'ENROLLMENT_IDENTITY_MISMATCH'
        WHERE pilot_quarantined_at IS NULL AND id = ${source.id}::uuid AND status IN ('pending', 'dispatched')`;
      continue;
    }
    // `processing` only covers Botpress narrative generation. `deliverNotification`
    // moves the row to `ambiguous` before any external send, so an expired
    // processing lease is proven pre-send and is safe to reclaim.
    await db`UPDATE post_sale_notifications SET status = 'pending', claim_token = NULL,
      lease_until = NULL, available_at = now(), last_error_code = 'NARRATIVE_LEASE_EXPIRED'
      WHERE pilot_quarantined_at IS NULL AND id = ${source.id}::uuid AND status = 'processing' AND lease_until <= now()
        AND provider_message_id IS NULL`;
    await db`UPDATE post_sale_notifications SET status = 'dead_letter', last_error_code = 'DISPATCH_ATTEMPTS_EXHAUSTED'
      WHERE pilot_quarantined_at IS NULL AND id = ${source.id}::uuid AND status IN ('pending', 'dispatched') AND dispatch_attempts >= 3
        AND (lease_until IS NULL OR lease_until <= now())`;
    const token = randomUUID();
    const [claimed] = await db<Array<{ id: string }>>`
      UPDATE post_sale_notifications SET status = 'dispatched', claim_token = ${token}::uuid,
        lease_until = now() + interval '90 seconds', dispatch_attempts = dispatch_attempts + 1,
        claimed_owner = ${route?.owner ?? null}, claimed_route_revision = ${route?.revision ?? null}
      WHERE pilot_quarantined_at IS NULL AND id = ${source.id}::uuid AND status IN ('pending', 'dispatched') AND available_at <= now()
        AND (lease_until IS NULL OR lease_until <= now()) AND dispatch_attempts < 3 RETURNING id`;
    if (!claimed) continue;
    try {
      if (direct) {
        await consumeDirectNotification(source.id, deps);
        dispatched++;
        continue;
      }
      const response = await fetchImpl(`${managed!.apiUrl}/v1/chat/events`, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
        headers: { authorization: `Bearer ${managed!.token}`, 'x-bot-id': managed!.botId, 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'studyxPostSale', payload: { notification_id: source.id, dispatch_token: token }, conversationId: source.botpress_conversation_id }),
      });
      if (!response.ok) throw new Error(`EVENT_HTTP_${response.status}`);
      const payload = await response.json() as { event?: { id?: string } };
      await db`UPDATE post_sale_notifications SET provider_event_id = ${payload.event?.id ?? null}
        WHERE pilot_quarantined_at IS NULL AND id = ${source.id}::uuid AND status = 'dispatched' AND claim_token = ${token}::uuid`;
      dispatched++;
    } catch {
      await db`UPDATE post_sale_notifications SET status = 'pending', lease_until = NULL,
        available_at = now() + make_interval(secs => ${30 * 2 ** source.dispatch_attempts}), last_error_code = 'EVENT_DISPATCH_FAILED'
        WHERE pilot_quarantined_at IS NULL AND id = ${source.id}::uuid AND status = 'dispatched' AND claim_token = ${token}::uuid`;
    }
  }
  return { dispatched };
}
export async function claimNotification(id: string, botpressConversationId: string, deps: Deps = {}, dispatchToken?: string) {
  const config = deps.config ?? loadPostSaleConfig();
  if (!config.enabled) return { claimed: false as const };
  accessConfig(config);
  const db = deps.db ?? defaultDb;
  await supersedePostSalePredecessors(db, { notificationId: id });
  const [source] = await sources(db, config, id);
  if (!source || (source.claimed_owner === 'botpress' && source.claim_token !== dispatchToken) || (dispatchToken !== undefined && source.claim_token !== dispatchToken) || source.botpress_conversation_id !== botpressConversationId || !await notificationOwnerMatches(db, source, 'botpress') || !validateNotificationSource(source)) return { claimed: false as const };
  const token = randomUUID();
  const [claimed] = await db<Array<{ id: string }>>`
    UPDATE post_sale_notifications SET status = 'processing', claim_token = ${token}::uuid,
      lease_until = now() + interval '120 seconds'
    WHERE pilot_quarantined_at IS NULL AND id = ${id}::uuid AND status = 'dispatched' AND claim_token = ${source.claim_token}::uuid AND lease_until > now() RETURNING id`;
  if (!claimed) return { claimed: false as const };
  return notificationClaimContext(db, source, token, config);
}
export const NarrativeSchema = z.object({
  intro: z.string().trim().min(1).max(500),
  suggestion: z.string().trim().max(180),
}).strict();

export type PostSaleContentErrorCode =
  | 'POST_SALE_UNAUTHORIZED_PROSE'
  | 'POST_SALE_UNEXPECTED_SUGGESTION'
  | 'POST_SALE_CHANGE_MUST_BE_OPTIONAL'
  | 'POST_SALE_ACCESS_NOT_VERIFIED';

export class PostSaleContentError extends Error {
  constructor(readonly code: PostSaleContentErrorCode) {
    super(code);
    this.name = 'PostSaleContentError';
  }
}

export function assemblePostSaleMessage(
  source: Pick<Source, 'kind' | 'student_was_created' | 'login_email' | 'login_url'>
    & Partial<Pick<Source, 'enrollment_status' | 'registration_name' | 'offering_name' | 'bonus_offerings' | 'verified_bonus_enrollments' | 'known_offering_names'>>,
  narrative?: z.infer<typeof NarrativeSchema>,
  templateConfig?: AccessTemplateConfig,
) {
  if (usesAccessTemplate({ ...source, enrollment_status: source.enrollment_status ?? null })) {
    return renderAccessTemplate({ ...source, enrollment_status: source.enrollment_status ?? null,
      offering_name: source.offering_name ?? '' }, templateConfig ?? loadAccessTemplateConfig());
  }
  const authored = NarrativeSchema.parse(narrative);
  const prose = `${authored.intro}\n${authored.suggestion}`;
  if (assertsRequiredPasswordChangeV1(prose)) throw new PostSaleContentError('POST_SALE_CHANGE_MUST_BE_OPTIONAL');
  if (/https?:|www\.|@|(?:Studyx|Escuela)\.123/iu.test(prose) || assertsModelCredentialValueV1(prose)) {
    throw new PostSaleContentError('POST_SALE_UNAUTHORIZED_PROSE');
  }
  if (assertsUnverifiedPostSaleAccessV1({ text: prose, access_ready: false,
    activated_course_names: [], known_course_names: source.known_offering_names ?? [] })) {
    throw new PostSaleContentError('POST_SALE_ACCESS_NOT_VERIFIED');
  }
  if (authored.suggestion) throw new PostSaleContentError('POST_SALE_UNEXPECTED_SUGGESTION');
  return authored.intro;
}
const WINDOW_CLOSED_REASON = 'WHATSAPP_SCOPED_SEND_NOT_ALLOWED';
const ACCESS_WINDOW_WAIT_MS = 24 * 3600 * 1000;
export async function deliverNotification(id: string, input: { claim_token: string; botpress_conversation_id?: string; narrative?: z.infer<typeof NarrativeSchema>;
  /** Driven by the system job lane: a retry stays 'queued' (the lane owns it) instead of returning to 'pending'. */
  lane?: boolean;
  /** The lane job's lease check, evaluated right before the provider call. */
  leaseGuard?: () => Promise<boolean> }, deps: Deps = {}) {
  const config = deps.config ?? loadPostSaleConfig();
  if (!config.enabled) return { outcome: 'disabled' };
  const templateConfig = accessConfig(config);
  const db = deps.db ?? defaultDb;
  const [source] = await sources(db, config, id);
  if (!source || (input.botpress_conversation_id ? source.botpress_conversation_id !== input.botpress_conversation_id || !await notificationOwnerMatches(db, source, 'botpress') : source.claimed_owner !== 'meta' || !await notificationOwnerMatches(db, source, 'meta')) || !validateNotificationSource(source)) return { outcome: 'not_authorized' };
  const deterministic = usesAccessTemplate(source);
  const narrative = deterministic ? undefined : input.narrative;
  const evidenceKey = `post-sale-evidence:${id}:${input.claim_token}:${sha256Hex(narrative ?? { template: 'access_v1' })}`;
  if (!deterministic) await auditLog({ action: 'post_sale.narrative.received', entity_type: 'post_sale_notification', entity_id: id,
    event_key: `${evidenceKey}:proposal`, payload: { narrative, backend_sha: backendReleaseSha() },
  }, db);
  let text: string;
  try {
    text = assemblePostSaleMessage(source, narrative, templateConfig);
  } catch (error) {
    if (error instanceof PostSaleContentError) {
      await auditLog({ action: 'post_sale.narrative.rejected', entity_type: 'post_sale_notification', entity_id: id,
        event_key: `${evidenceKey}:rejection`, payload: { code: error.code, subject: 'post_sale_narrative' },
      }, db);
      return { outcome: 'invalid_content' as const, reason: error.code };
    }
    throw error;
  }
  const authorization = buildAuthorizedEgress({
    content: text,
    authorized_urls: deterministic ? [templateConfig.campusUrl] : [],
    // Owner-authorized deterministic content carries its full fact manifest.
    // Model prose on payment/delay events retains all normal egress controls.
    protected_facts: deterministic ? protectedFactsInContentV1(text) : [],
  });
  if (!verifyAuthorizedEgress({ content: text, manifest: authorization }).ok) {
    await auditLog({ action: 'post_sale.narrative.rejected', entity_type: 'post_sale_notification', entity_id: id,
      event_key: `${evidenceKey}:egress-rejection`, payload: { code: 'POST_SALE_EGRESS_INVALID', subject: 'post_sale_narrative' },
    }, db);
    return { outcome: 'invalid_content' as const, reason: 'POST_SALE_EGRESS_INVALID' as const };
  }
  // A lane job whose lease lapsed must not freeze the row as ambiguous: hand it back so the new lease holder sends it.
  if (input.leaseGuard && !await input.leaseGuard()) {
    await db`UPDATE post_sale_notifications SET status='queued', lease_until=NULL
      WHERE pilot_quarantined_at IS NULL AND id=${id}::uuid AND status='processing' AND claim_token=${input.claim_token}::uuid`;
    return { outcome: 'queued' as const, reason: SYSTEM_JOB_LEASE_LOST };
  }
  const [locked] = await db<Array<{ id: string }>>`
    UPDATE post_sale_notifications SET status = 'ambiguous', last_error_code = 'SEND_IN_PROGRESS'
    WHERE pilot_quarantined_at IS NULL AND id = ${id}::uuid AND status = 'processing' AND claim_token = ${input.claim_token}::uuid
      AND lease_until > now() RETURNING id`;
  if (!locked) return { outcome: 'claim_lost' };
  await auditLog({ action: 'post_sale.narrative.authorized', entity_type: 'post_sale_notification', entity_id: id,
    event_key: `${evidenceKey}:authorized`, payload: { authorized_text: deterministic && source.student_was_created
        ? text.split(templateConfig.initialPassword).join('[REDACTED]') : text,
      authorized_content_hash: authorization.content_hash,
      ...(deterministic ? { template_version: 'access_v1', delivery_mode: 'access_template' }
        : { authorized_egress: authorization }), backend_sha: backendReleaseSha() },
  }, db);
  // Transition before external I/O: a crash cannot silently send the credentials twice.
  const sender = deps.sender ?? createManagedOutboundSender(db, source.botpress_conversation_id ?? undefined, undefined, false, undefined, true);
  let result;
  try {
    const [eligible]=await db`SELECT id FROM post_sale_notifications WHERE id=${id}::uuid AND pilot_quarantined_at IS NULL`;
    if(!eligible)return {outcome:'claim_lost'};
    result = await sender({ workspaceId: source.workspace_id, contactId: source.contact_id,
      conversationId: source.conversation_id, text, authorizedEgress: authorization,
      ...(source.claimed_owner && source.claimed_route_revision ? { expectedWhatsAppRoute: { owner: source.claimed_owner, revision: Number(source.claimed_route_revision) } } : {}),
      idempotencyKey: `post-sale:${source.payment_id}:${source.kind}`, purpose: 'transactional', leaseGuard: input.leaseGuard,
      ...(deterministic && source.student_was_created ? { auditRedactions: [templateConfig.initialPassword] } : {}) });
  } catch {
    return { outcome: 'ambiguous' };
  }
  // A retryable transport outcome alone does not prove that WhatsApp refused
  // the request. Only the sender's durable confirmed refusal permits a retry.
  const [confirmedRetry] = result.outcome === 'retryable' ? await db<Array<{ confirmed_refusal: boolean }>>`
    SELECT confirmed_refusal FROM studyx_private.whatsapp_async_dispatches
    WHERE workspace_id=${source.workspace_id}::uuid AND contact_id=${source.contact_id}::uuid
      AND idempotency_key=${`post-sale:${source.payment_id}:${source.kind}`}
      AND confirmed_refusal=true AND request_count>0 AND request_count<3
      AND retry_available_at IS NOT NULL AND result IS NULL` : [];
  const held = result.outcome === 'rejected_by_policy';
  // A closed 24 h window does not reopen by retrying: back off, and after a day hand it to a human (needs a template).
  const windowClosed = held && result.reason === WINDOW_CLOSED_REASON;
  const windowExpired = windowClosed && Date.now() - new Date(source.created_at).getTime() > ACCESS_WINDOW_WAIT_MS;
  const retryStatus = input.lane ? 'queued' : 'pending';
  const status = result.outcome === 'sent' ? 'sent' : confirmedRetry ? retryStatus
    : result.outcome === 'retryable' ? 'ambiguous' : windowExpired ? 'needs_template' : held ? retryStatus : 'dead_letter';
  const retryHeld = held && !windowExpired;
  const [settled] = await db<Array<{ id: string }>>`UPDATE post_sale_notifications SET status = ${status}, provider_message_id = ${result.providerMessageId},
    sent_at = CASE WHEN ${status} = 'sent' THEN now() ELSE NULL END, last_error_code = ${result.reason}, lease_until = NULL,
    dispatch_attempts = CASE WHEN ${retryHeld} THEN greatest(dispatch_attempts-1,0) ELSE dispatch_attempts END,
    available_at = CASE WHEN ${!!confirmedRetry} THEN (SELECT retry_available_at FROM studyx_private.whatsapp_async_dispatches
      WHERE workspace_id=${source.workspace_id}::uuid AND contact_id=${source.contact_id}::uuid
        AND idempotency_key=${`post-sale:${source.payment_id}:${source.kind}`})
      WHEN ${retryHeld && windowClosed} THEN now() + interval '10 minutes'
      WHEN ${retryHeld} THEN now() + interval '30 seconds' ELSE available_at END
    WHERE pilot_quarantined_at IS NULL AND id = ${id}::uuid AND status = 'ambiguous' AND claim_token = ${input.claim_token}::uuid RETURNING id`;
  if (settled && status === 'needs_template') {
    logger.error({ event: 'post_sale.needs_template', notification_id: id, payment_id: source.payment_id, kind: source.kind, reason: result.reason });
  }
  if (status === 'sent') await dispatchNotifications(source.payment_id, deps);
  return input.lane ? { outcome: status, reason: result.reason } : { outcome: status };
}
export async function runPostSalePipeline(paymentId?: string) {
  if (!loadPostSaleConfig().enabled) return { enabled: false };
  if (pilotDeployment() && (!paymentId || !await ownsPrivate7602Operation(defaultDb, paymentId, 'payment'))) return { enabled: false };
  const startedAt = Date.now();
  let enrollment;
  // The webhook responds immediately; its bounded background task retries transient
  // Central failures without requiring a minute-level cron or another customer turn.
  for (let attempt = 0; attempt < 3; attempt++) {
    enrollment = await runEnrollmentWorker({ scoped: true, payment_id: paymentId, limit: paymentId ? 1 : 10 });
    await dispatchNotifications(paymentId).catch(() => logger.warn({ event: 'post_sale.dispatch_failed' }));
    if (!paymentId) break;
    const [job] = await defaultDb<Array<{ status: string; available_at: Date; attempt_count: number }>>`
      SELECT status, available_at, attempt_count FROM fulfillment_jobs WHERE payment_id = ${paymentId}::uuid`;
    if (!job || job.status !== 'failed_retryable' || job.attempt_count >= 3) break;
    const delay = Math.max(0, job.available_at.getTime() - Date.now() + 250);
    if (Date.now() - startedAt + delay + 60000 > 240000) break;
    await new Promise(resolve => setTimeout(resolve, delay));
  }
  return { enabled: true, enrollment };
}

export async function releaseNotification(id: string, token: string, deps: Deps = {}) {
  const db = deps.db ?? defaultDb;
  await db`UPDATE post_sale_notifications SET status = 'pending', lease_until = NULL,
    available_at = now() + interval '30 seconds', last_error_code = 'NARRATIVE_GENERATION_FAILED'
    WHERE pilot_quarantined_at IS NULL AND id = ${id}::uuid AND status = 'processing' AND claim_token = ${token}::uuid`;
  return { outcome: 'released' };
}

/** Read at enqueue time. Off (default) keeps the direct send exactly as it was. */
const laneEnabled = () => laneOn('POST_SALE');
type LanePayload = { notification_id: string; claim_token: string };

/**
 * Lane hand-off: the guarded CAS processing -> queued and the enqueue are ONE statement, so a lost claim never
 * leaves a job and an enqueued job always has a queued row. The job key carries the claim token: a superseded
 * job is settled terminally, and the recomposed notification needs a new job.
 */
async function queueNotification(db: postgres.Sql, source: Source, token: string, composedAt: Date) {
  const route = await notificationRoute(db, source);
  if (route === 'hold' || !route || route.owner !== 'meta') throw new Error('POST_SALE_LANE_ROUTE_CHANGED');
  const payload: LanePayload = { notification_id: source.id, claim_token: token };
  const queued = await db<Array<{ job_id: string }>>`
    WITH queued AS (
      UPDATE post_sale_notifications SET status='queued', lease_until=NULL
      WHERE pilot_quarantined_at IS NULL AND id=${source.id}::uuid AND status='processing' AND claim_token=${token}::uuid
        AND lease_until>now() RETURNING id)
    SELECT (studyx_private.whatsapp_system_enqueue(${route.scope.workspaceId}::uuid,${route.scope.wabaId},${route.scope.phoneNumberId},
      ${source.contact_id}::uuid,'post_sale',q.id,${`post-sale:${source.payment_id}:${source.kind}:${token}`},
      ${JSON.stringify(payload)}::text::jsonb,${JSON.stringify({ owner: 'meta', revision: route.revision })}::text::jsonb,
      ${composedAt.toISOString()}::timestamptz,'none')).id AS job_id FROM queued q`;
  return queued.length ? { outcome: 'queued' } : { outcome: 'claim_lost' };
}

type LaneResult = { outcome: SendOutcome; reason: string | null };
const notQueued = (reason: string): LaneResult => ({ outcome: 'rejected_by_policy', reason });
const OWNER_CHANGED = 'WHATSAPP_SCHEDULE_OWNER_CHANGED';

/**
 * Handler of the `post_sale` system job. Re-checks everything that can change between compose and send, then sends
 * through deliverNotification (same text, egress checks, `post-sale:{payment}:{kind}` key as the direct path).
 */
export async function runPostSaleLaneJob(job: WhatsAppSystemJob, deps: Deps = {}): Promise<LaneResult> {
  const config = deps.config ?? loadPostSaleConfig();
  if (!config.enabled) return { outcome: 'retryable', reason: 'POST_SALE_DISABLED' };
  const db = deps.db ?? defaultDb;
  const { notification_id: id, claim_token: token } = job.payload as LanePayload;
  const [row] = await db<Array<{ status: string; claim_token: string | null; quarantined: boolean }>>`
    SELECT status, claim_token, pilot_quarantined_at IS NOT NULL AS quarantined FROM post_sale_notifications WHERE id=${id}::uuid`;
  // A re-run after the send already finished, or one that froze mid-send, never sends again.
  if (row?.status === 'sent') return { outcome: 'sent', reason: null };
  if (row?.status === 'ambiguous' && row.claim_token === token) return { outcome: 'retryable', reason: 'LOGICAL_SEND_UNCERTAIN' };
  if (!row || row.quarantined || row.claim_token !== token || !['queued', 'processing'].includes(row.status)) return notQueued('POST_SALE_LEDGER_NOT_QUEUED');
  const [source] = await sources(db, config, id, undefined, true);
  if (!source) return notQueued('POST_SALE_SOURCE_UNAVAILABLE');
  if (isPilotScopeConfigInvalid()) return { outcome: 'retryable', reason: 'PILOT_CONFIG_INVALID' };
  if (!await isPilotPaymentEffectAllowed(db, { paymentId: source.payment_id, workspaceId: source.workspace_id, contactId: source.contact_id }, 'post_sale')) {
    return notQueued('PILOT_SCOPE_DENIED');
  }
  if (!validateNotificationSource(source)) return notQueued('ENROLLMENT_IDENTITY_MISMATCH');
  if (!await notificationOwnerMatches(db, source, 'meta')) return notQueued(OWNER_CHANGED);
  const [claimed] = await db<Array<{ id: string }>>`UPDATE post_sale_notifications SET status='processing', lease_until=now()+interval '120 seconds'
    WHERE pilot_quarantined_at IS NULL AND id=${id}::uuid AND claim_token=${token}::uuid
      AND (status='queued' OR (status='processing' AND lease_until<=now())) RETURNING id`;
  if (!claimed) return notQueued('POST_SALE_LEDGER_NOT_QUEUED');
  let delivered: { outcome: string; reason?: string | null };
  try {
    delivered = await deliverNotification(id, { claim_token: token, narrative: source.prepared_narrative ?? undefined, lane: true, leaseGuard: job.leaseOwned }, deps);
  } catch {
    // Nothing was sent (the send is preceded by the ambiguous marker): hand the row back to the lane for a retry.
    await db`UPDATE post_sale_notifications SET status='queued', lease_until=NULL
      WHERE pilot_quarantined_at IS NULL AND id=${id}::uuid AND status='processing' AND claim_token=${token}::uuid`;
    return { outcome: 'retryable', reason: 'POST_SALE_DELIVERY_FAILED' };
  }
  switch (delivered.outcome) {
    case 'sent': return { outcome: 'sent', reason: null };
    case 'queued': return { outcome: 'retryable', reason: delivered.reason ?? 'CONFIRMED_RETRY_PENDING' };
    case 'ambiguous': return { outcome: 'retryable', reason: 'LOGICAL_SEND_UNCERTAIN' };
    case 'dead_letter': return notQueued(delivered.reason ?? 'POST_SALE_DEAD_LETTER');
    case 'needs_template': return notQueued(delivered.reason ?? 'POST_SALE_NEEDS_TEMPLATE');
    case 'invalid_content':
      // Proven pre-send: back to pending so the direct claim recomposes it (bounded by dispatch_attempts).
      await db`UPDATE post_sale_notifications SET status='pending', claim_token=NULL, lease_until=NULL, prepared_narrative=NULL,
        available_at=now()+interval '30 seconds', last_error_code=${delivered.reason ?? 'POST_SALE_CONTENT_INVALID'}
        WHERE pilot_quarantined_at IS NULL AND id=${id}::uuid AND status='processing' AND claim_token=${token}::uuid`;
      return notQueued(delivered.reason ?? 'POST_SALE_CONTENT_INVALID');
    default: return notQueued('POST_SALE_CLAIM_LOST');
  }
}

/**
 * Settler of the `post_sale` job. The send branches (sent / ambiguous / dead_letter / confirmed retry) are written by
 * deliverNotification inside the handler; this covers the settlements decided WITHOUT a send. A post-sale message is
 * never dropped: superseded, expired and owner-changed jobs put the row back to pending to be recomposed.
 */
export async function settlePostSaleLaneJob(job: WhatsAppSystemJob, settlement: WhatsAppSystemSettlement, deps: Deps = {}) {
  const db = deps.db ?? defaultDb;
  const { notification_id: id, claim_token: token } = job.payload as LanePayload;
  if (settlement.state === 'completed' && settlement.classification === 'completed') return;
  if (settlement.state === 'pending') return;
  if (settlement.state === 'dead' && ['PILOT_SCOPE_DENIED', 'POST_SALE_LEDGER_NOT_QUEUED'].includes(settlement.reason)) return;
  if (settlement.state === 'dead' && settlement.reason === 'ENROLLMENT_IDENTITY_MISMATCH') {
    await db`UPDATE post_sale_notifications SET status='dead_letter', last_error_code='ENROLLMENT_IDENTITY_MISMATCH'
      WHERE pilot_quarantined_at IS NULL AND id=${id}::uuid AND status='queued' AND claim_token=${token}::uuid`;
    return;
  }
  const stale = settlement.classification === 'superseded' || settlement.classification === 'expired' || settlement.reason === OWNER_CHANGED;
  const [reverted] = await db<Array<{ payment_id: string }>>`UPDATE post_sale_notifications SET status='pending', claim_token=NULL, lease_until=NULL,
      prepared_narrative=NULL, available_at=now(), last_error_code=${settlement.reason},
      dispatch_attempts=CASE WHEN ${stale} THEN greatest(dispatch_attempts-1,0) ELSE dispatch_attempts END
    WHERE pilot_quarantined_at IS NULL AND id=${id}::uuid AND status='queued' AND claim_token=${token}::uuid RETURNING payment_id`;
  if (!reverted) return;
  // Recompose and requeue now; the 5-minute cron picks it up if this fails.
  await dispatchNotifications(reverted.payment_id, deps).catch(() => logger.warn({ event: 'post_sale.lane_requeue_failed' }));
}

export interface ReconciledNotification { notification_id: string; payment_id: string; kind: NotificationKind; outcome: 'sent' | 'queued' | 'pending' | 'needs_review' }

/**
 * Resolves post-sale rows stuck in `ambiguous` (see studyx_private.post_sale_reconcile_ambiguous): never re-sends credentials
 * on its own. `needs_review` is terminal and consultable; each one is logged once because it leaves `ambiguous`.
 */
export async function reconcileAmbiguousNotifications(deps: Pick<Deps, 'db'> = {}): Promise<ReconciledNotification[]> {
  const db = deps.db ?? defaultDb;
  const rows = await db<ReconciledNotification[]>`SELECT notification_id, payment_id, kind, outcome FROM studyx_private.post_sale_reconcile_ambiguous()`;
  for (const row of rows) {
    if (row.outcome === 'needs_review') logger.error({ event: 'post_sale.needs_review', notification_id: row.notification_id, payment_id: row.payment_id, kind: row.kind });
    else logger.warn({ event: 'post_sale.ambiguous_reconciled', notification_id: row.notification_id, outcome: row.outcome });
  }
  return rows;
}
