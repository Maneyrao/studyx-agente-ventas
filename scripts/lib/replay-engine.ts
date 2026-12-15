/**
 * Replay of real conversations against the checkout this file lives in.
 *
 * Isolation (every layer is enforced here, not trusted):
 *  - the environment must pass assertIsolatedEvaluationEnvironmentV1 (loopback disposable DB, no
 *    external-effect credentials, synthetic payment links);
 *  - global fetch is replaced: only https://api.deepseek.com is forwarded (or answered by an injected
 *    handler in tests), graph.facebook.com is captured as the "sent" reply, anything else throws.
 *
 * Modes:
 *  - prefix (default): for every turn t of a conversation, the ORIGINAL history before t is seeded in the
 *    eval DB and only the inbound of t is run through the real capture -> drain -> run-agent-a-turn path.
 *  - full: the conversation is fed turn by turn into one chat and the candidate's own replies become the
 *    history (continuity).
 */
import { randomInt, randomUUID } from 'node:crypto';
import { assertIsolatedEvaluationEnvironmentV1, assertExternalModelPolicyV1, assertCommittedSyntheticConversationsV1, EvaluationModelBudgetV1 } from './eval-isolation';
import type { ExportedConversation, ExportedMessage } from './conversation-export';

export interface ReplayTurn {
  index: number;
  historyBefore: ExportedMessage[];
  inbound: ExportedMessage[];
  originalResponse: ExportedMessage[];
}

/** A turn = a run of consecutive inbound messages plus the outbound run that answered it. */
export function splitIntoTurns(messages: readonly ExportedMessage[]): ReplayTurn[] {
  const turns: ReplayTurn[] = [];
  let i = 0;
  while (i < messages.length) {
    if (messages[i].direction !== 'inbound') { i++; continue; }
    const start = i;
    const inbound: ExportedMessage[] = [];
    while (i < messages.length && messages[i].direction === 'inbound') inbound.push(messages[i++]);
    const originalResponse: ExportedMessage[] = [];
    while (i < messages.length && messages[i].direction === 'outbound') originalResponse.push(messages[i++]);
    turns.push({ index: turns.length + 1, historyBefore: messages.slice(0, start), inbound, originalResponse });
  }
  return turns;
}

export interface SentPart { type: string; text: string }
export interface CandidateTurn {
  conversation: string;
  turn: number;
  mode: 'prefix' | 'full';
  rep: number;
  inbound: string[];
  original_response: string[];
  candidate: {
    bubbles: string[];
    text: string;
    sends: string[];
    decision: { response_type: string | null; business_action: unknown; failure_codes: string[]; reason_code: string | null;
      prompt_version: string | null } | null;
    error: string | null;
  };
}

export type DeepseekHandler = (request: Request | URL | string, init?: RequestInit) => Promise<Response>;

export interface ReplayOptions {
  conversations: readonly ExportedConversation[];
  mode: 'prefix' | 'full';
  reps: number;
  limit?: number;
  fixtureSource?: 'synthetic' | 'real_export';
  allowLiveModel?: boolean;
  maxModelCalls?: number;
  /** Intercepted model seam. Undefined means the fixed offline stub by default. */
  deepseekHandler?: DeepseekHandler;
  onTurn?: (turn: CandidateTurn) => void | Promise<void>;
  workspaceSlug?: string;
}

const SYNTHETIC_ENV: Record<string, string> = {
  AGENT_A_BRAIN_V1_ENABLED: 'true', AGENT_A_BRAIN_V1_SHADOW: 'false', AGENT_A_PLANNERLESS_V2: 'true',
  AGENT_A_ADVISOR_NAME: 'Emma', STUDYX_WHATSAPP_DIRECT_ENABLED: 'true',
  ORCHESTRATOR_API_KEY: 'fixture', ORCHESTRATOR_KEY_ID: 'fixture', STUDYX_SIGNING_SECRET: 'fixture', CRON_SECRET: 'fixture',
  PAYMENT_LINK_12M: 'https://pay.example.test/12m', PAYMENT_LINK_6M: 'https://pay.example.test/6m',
  PAYMENT_LINK_CONTADO: 'https://pay.example.test/contado',
  WHATSAPP_CLOUD_GRAPH_API_VERSION: 'v22.0',
  STUDYX_EVAL_API_BASE_URL: 'http://127.0.0.1:3217',
};

function applyEnvironment(workspaceSlug: string, account: { businessAccountId: string; phoneNumberId: string }) {
  for (const [key, value] of Object.entries(SYNTHETIC_ENV)) process.env[key] ??= value;
  process.env.BUSINESS_WORKSPACE_SLUG = workspaceSlug;
  process.env.WHATSAPP_CLOUD_PHONE_NUMBER_ID = account.phoneNumberId;
  process.env.WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID = account.businessAccountId;
  // The tests/helpers/db guard owns the TEST_DATABASE_URL -> DATABASE_URL pinning; here DATABASE_URL must already be local.
  assertIsolatedEvaluationEnvironmentV1(process.env);
  // Set the in-process intercepted channel token only AFTER rejecting any inherited real credential.
  process.env.WHATSAPP_CLOUD_ACCESS_TOKEN = 'fixture';
}

interface Transport { sends: SentPart[]; deepseekCalls: number }

export const stubReplayModel: DeepseekHandler = async () => Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({
  schema_version: 1, move: { schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: [], confidence: 1 },
  response: { messages: ['[stub] respuesta fija'], call_offer: null }, proposed_action: { type: 'none' }, course_mentions: [],
  support_issue: null, profile_updates: [], profile_requests: [], used_fact_ids: [], used_memory_ids: [], memory_candidates: [], repair_of: null,
}) }] }] });

export function installReplayFetchGuardV1(transport: Transport, handler: DeepseekHandler | undefined, budget?: EvaluationModelBudgetV1): () => void {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (request: RequestInfo | URL, init?: RequestInit) => {
    const target = new URL(request instanceof Request ? request.url : String(request));
    if (target.protocol === 'https:' && !target.username && !target.password && !target.port
      && target.hostname === 'api.deepseek.com' && target.pathname === '/responses' && !target.search && !target.hash) {
      transport.deepseekCalls++;
      if (handler) return handler(request, init);
      if (!budget) throw new Error('REPLAY_EXTERNAL_MODEL_DISABLED');
      budget.consume();
      return realFetch(request, init);
    }
    if (target.protocol === 'https:' && !target.username && !target.password && !target.port && target.hostname === 'graph.facebook.com' && target.pathname.endsWith('/messages')) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.typing_indicator) return Response.json({ success: true });
      const type = String(body.type ?? 'text');
      transport.sends.push({ type, text: String(body.text?.body ?? body.image?.caption ?? body.document?.caption ?? '') });
      return Response.json({ messages: [{ id: `wamid.out.${randomUUID()}` }] });
    }
    throw new Error(`REPLAY_FORBIDDEN_EXTERNAL_TRANSPORT:${target.hostname}`);
  }) as typeof fetch;
  return () => { globalThis.fetch = realFetch; };
}

export async function runReplay(options: ReplayOptions): Promise<CandidateTurn[]> {
  let budget: EvaluationModelBudgetV1 | undefined;
  if (options.allowLiveModel) {
    assertExternalModelPolicyV1({ enabled: true, source: options.fixtureSource, maxCalls: options.maxModelCalls });
    assertCommittedSyntheticConversationsV1(options.conversations);
    budget = new EvaluationModelBudgetV1(options.maxModelCalls!);
  }
  const originalEnvironment = { ...process.env };
  try {
  if (!options.allowLiveModel) process.env.DEEPSEEK_API_KEY = 'fixture';
  const workspaceSlug = options.workspaceSlug ?? 'studyx';
  const account = { businessAccountId: String(randomInt(100000, 999999)), phoneNumberId: String(randomInt(100000, 999999)) };
  applyEnvironment(workspaceSlug, account);

  const [{ sql }, { drainWhatsAppInbox }, { processCapture, processStatus }, { PostgresWhatsAppInboxJobs },
    { captureWhatsAppWebhookBatch }, { PostgresWhatsAppRouteStore }] = await Promise.all([
    import('@/lib/db/orchestrator'),
    import('@/features/messaging/application/drain-whatsapp-inbox'),
    import('@/features/messaging/application/run-whatsapp-direct-job'),
    import('@/features/messaging/adapters/postgres-whatsapp-inbox-jobs'),
    import('@/features/messaging/adapters/postgres-whatsapp-webhook-inbox'),
    import('@/features/messaging/adapters/postgres-whatsapp-route-store'),
  ]);
  await import('@/features/messaging/application/system-jobs');

  const transport: Transport = { sends: [], deepseekCalls: 0 };
  const restoreFetch = installReplayFetchGuardV1(transport, options.deepseekHandler ?? (options.allowLiveModel ? undefined : stubReplayModel), budget);
  const results: CandidateTurn[] = [];
  try {
    const [workspace] = await sql<{ id: string }[]>`SELECT id FROM workspaces WHERE slug = ${workspaceSlug} AND status = 'active'`;
    if (!workspace) throw new Error(`REPLAY_WORKSPACE_MISSING:${workspaceSlug} (use a cluster raised with --seed)`);
    const workspaceId = workspace.id;
    await new PostgresWhatsAppRouteStore(sql).create({ workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId }, 'meta');
    const scope = { workspaceId, wabaId: account.businessAccountId, phoneNumberId: account.phoneNumberId };
    const jobs = () => new PostgresWhatsAppInboxJobs(sql, scope);
    const drain = (workerId: string) => drainWhatsAppInbox({ enabled: true, jobs: jobs(), workerId, deadlineMs: 45_000, processCapture, processStatus });

    const pilotFor = (sender: string) => { process.env.STUDYX_WHATSAPP_PILOT_SCOPE_JSON = JSON.stringify({
      ...scope, participantPhoneE164: `+${sender}`, allowedEffects: ['turn', 'message', 'projection', 'media'] }); };

    async function capture(sender: string, text: string, occurredAt: Date) {
      const messageId = `wamid.${randomUUID()}`;
      await captureWhatsAppWebhookBatch(workspaceSlug, account, [{ kind: 'message', message_id: messageId, status: '',
        occurred_at: occurredAt.toISOString(), payload: { message: { id: messageId, from: sender, type: 'text', text: { body: text } } } }], sql);
      const [row] = await sql<{ id: string }[]>`SELECT id FROM studyx_private.whatsapp_webhook_inbox WHERE message_id = ${messageId}`;
      return row.id;
    }

    /** Creates contact, thread, identity and the open conversation with the given history (timestamps shifted so the last inbound is "now"). */
    async function seedHistory(sender: string, history: readonly ExportedMessage[], anchorOriginal: string) {
      const shiftMs = Date.now() - Date.parse(anchorOriginal);
      const [contact] = await sql<{ id: string }[]>`INSERT INTO contacts(phone, channel_origin) VALUES(${`+${sender}`}, 'whatsapp') RETURNING id`;
      await sql`INSERT INTO workspace_contacts(workspace_id, contact_id, source_channel) VALUES(${workspaceId}, ${contact.id}, 'whatsapp')`;
      const [thread] = await sql<{ id: string }[]>`INSERT INTO channel_threads(contact_id, provider, integration_id, channel, external_conversation_id, metadata)
        VALUES(${contact.id}, 'whatsapp_cloud', ${`${account.businessAccountId}:${account.phoneNumberId}`}, 'whatsapp', ${sender},
          ${sql.json({ workspace_id: workspaceId, business_account_id: account.businessAccountId, bot_phone_number_id: account.phoneNumberId, external_user_id: sender })})
        RETURNING id`;
      await sql`INSERT INTO studyx_private.whatsapp_scoped_identities(workspace_id, waba_id, phone_number_id, sender_id, contact_id, canonical_thread_id)
        VALUES(${workspaceId}, ${account.businessAccountId}, ${account.phoneNumberId}, ${sender}, ${contact.id}, ${thread.id})`;
      if (history.length === 0) return;
      const [conversation] = await sql<{ id: string }[]>`INSERT INTO conversations(contact_id, channel, channel_thread_id)
        VALUES(${contact.id}, 'whatsapp', ${thread.id}) RETURNING id`;
      for (const message of history) {
        const at = new Date(Date.parse(message.created_at) + shiftMs);
        await sql`INSERT INTO messages(conversation_id, contact_id, direction, content, created_at)
          VALUES(${conversation.id}, ${contact.id}, ${message.direction}, ${message.text}, ${at})`;
      }
    }

    async function runTurn(sender: string, inbound: readonly ExportedMessage[], workerTag: string) {
      transport.sends.length = 0;
      const ids: string[] = [];
      for (const message of inbound) ids.push(await capture(sender, message.text, new Date()));
      let error: string | null = null;
      for (let attempt = 0; attempt < 6; attempt++) {
        await drain(`${workerTag}-${attempt}`);
        const states = await sql<{ state: string }[]>`SELECT state FROM studyx_private.whatsapp_inbox_jobs WHERE capture_id = ANY(${ids}::uuid[])`;
        if (states.every(row => row.state === 'completed')) { error = null; break; }
        error = `JOB_STATES:${states.map(row => row.state).join(',')}`;
      }
      const [decision] = await sql<{ response_type: string | null; business_action: unknown; diagnostics: { failure_codes?: string[] } | null;
        reason_code: string | null; prompt_version: string | null }[]>`
        SELECT d.response_type, d.business_action, d.diagnostics, d.reason_code, d.prompt_version
        FROM agent_decisions d JOIN messages m ON m.id = d.turn_id JOIN contacts c ON c.id = m.contact_id
        WHERE c.phone = ${`+${sender}`} ORDER BY d.created_at DESC LIMIT 1`;
      const sends = [...transport.sends];
      const bubbles = sends.filter(part => part.text.trim()).map(part => part.text.trim());
      return {
        bubbles, text: bubbles.join('\n\n'), sends: sends.map(part => part.type), error,
        decision: decision ? { response_type: decision.response_type, business_action: decision.business_action,
          failure_codes: decision.diagnostics?.failure_codes ?? [], reason_code: decision.reason_code, prompt_version: decision.prompt_version } : null,
      };
    }

    const conversations = options.limit ? options.conversations.slice(0, options.limit) : options.conversations;
    for (const conversation of conversations) {
      const turns = splitIntoTurns(conversation.messages);
      for (let rep = 1; rep <= options.reps; rep++) {
        if (options.mode === 'full') {
          const sender = `1555${randomInt(1_000_000, 9_999_999)}`;
          pilotFor(sender);
          await seedHistory(sender, [], new Date().toISOString());
          for (const turn of turns) {
            const candidate = await runTurn(sender, turn.inbound, `full-${conversation.id}-${rep}-${turn.index}`);
            const record: CandidateTurn = { conversation: conversation.id, turn: turn.index, mode: 'full', rep,
              inbound: turn.inbound.map(m => m.text), original_response: turn.originalResponse.map(m => m.text), candidate };
            results.push(record);
            await options.onTurn?.(record);
          }
        } else {
          for (const turn of turns) {
            const sender = `1555${randomInt(1_000_000, 9_999_999)}`;
            pilotFor(sender);
            await seedHistory(sender, turn.historyBefore, turn.inbound[0].created_at);
            const candidate = await runTurn(sender, turn.inbound, `prefix-${conversation.id}-${rep}-${turn.index}`);
            const record: CandidateTurn = { conversation: conversation.id, turn: turn.index, mode: 'prefix', rep,
              inbound: turn.inbound.map(m => m.text), original_response: turn.originalResponse.map(m => m.text), candidate };
            results.push(record);
            await options.onTurn?.(record);
          }
        }
      }
    }
  } finally {
    restoreFetch();

  }
  return results;
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
    Object.assign(process.env, originalEnvironment);
  }
}
