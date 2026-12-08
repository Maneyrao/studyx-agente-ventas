import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { AgentAContextV1Schema, type AgentAContextV1 } from '../botpress-agent/src/schemas/agent-a-brain';
import { generateDeepSeekAgentATurnProposalV1 } from '../botpress-agent/src/lib/conversation/agent-a-brain';
import { resolveAgentAPlannerlessProposalV2 } from '../botpress-agent/src/lib/conversation/resolve-agent-a-plannerless';
import { STUDYX_AGENT_A_CANONICAL_PROMPT_VERSION } from '../botpress-agent/src/prompts/studyx-agent-a-canonical.generated';
import { AGENT_A_BRAIN_PROMPT_VERSION } from '../botpress-agent/src/prompts/agent-a-brain-v1';

const MAX_PROVIDER_REQUESTS = 8;
const MODEL = 'deepseek-v4-flash';
const OUTPUT_DIR = path.join(process.cwd(), 'docs/reports/evidence/2026-12-08-natural-sales-v219');
const ZERO_UUID = '00000000-0000-4000-8000-000000000001';
const courses = [
  { code: 'publicidad-en-redes-sociales', fact_id: 'offering:publicidad-en-redes-sociales:name:v1', display_name: 'Publicidad en Redes Sociales', area_code: 'marketing' },
  { code: 'diseno-grafico', fact_id: 'offering:diseno-grafico:name:v1', display_name: 'Diseño Gráfico', area_code: 'diseno' },
  { code: 'electricidad', fact_id: 'offering:electricidad:name:v1', display_name: 'Electricidad', area_code: 'oficios' },
];

type ReplayCase = { id: string; version: 'baseline-v218-v127' | 'candidate-v219'; text: string[]; history?: { direction: 'inbound' | 'outbound'; content: string }[]; course?: string; stage?: AgentAContextV1['commercial_state']['stage']; preference?: AgentAContextV1['commercial_state']['call_preference']; callCount?: 0 | 1 | 2; lastCall?: NonNullable<AgentAContextV1['commercial_state']['last_call_result']> };

const cases: ReplayCase[] = [
  { id: 'baseline-discovery-work-usa', version: 'baseline-v218-v127', text: ['trabajar por mi cuenta', 'me mudé hace poco a USA'] },
  { id: 'baseline-recommendation-indecision', version: 'baseline-v218-v127', text: ['No sé, qué me recomiendas?'], history: [
    { direction: 'inbound', content: 'Me interesa aprender algo para trabajar por mi cuenta.' },
    { direction: 'outbound', content: 'Qué área te llama más la atención?' },
  ] },
  { id: 'candidate-discovery-work-usa', version: 'candidate-v219', text: ['trabajar por mi cuenta', 'me mudé hace poco a USA'] },
  { id: 'candidate-recommendation-indecision', version: 'candidate-v219', text: ['No sé, qué me recomiendas?'], history: [
    { direction: 'inbound', content: 'Me interesa aprender algo para trabajar por mi cuenta.' },
    { direction: 'outbound', content: 'Qué área te llama más la atención?' },
  ] },
  { id: 'candidate-selected-course', version: 'candidate-v219', text: ['Sí, ese es el curso que quiero. Cuánto cuesta?'], course: 'publicidad-en-redes-sociales', stage: 'course_selected', history: [
    { direction: 'inbound', content: 'Quiero aprender a conseguir clientes para mi emprendimiento.' },
    { direction: 'outbound', content: 'Publicidad en Redes Sociales te puede servir para promocionar lo que ofreces.' },
  ] },
  { id: 'candidate-proactive-opening', version: 'candidate-v219', text: ['Quiero aprender diseño para ofrecerlo por mi cuenta.'], history: [
    { direction: 'inbound', content: 'Hola, vi un anuncio y quiero información.' },
    { direction: 'outbound', content: 'Hola, soy Emma, asesora de Studyx. Qué te gustaría aprender?' },
  ] },
  { id: 'candidate-persistent-doubt', version: 'candidate-v219', text: ['Todavía no estoy segura, me da dudas pagar online.'], course: 'publicidad-en-redes-sociales', stage: 'course_selected', history: [
    { direction: 'inbound', content: 'Me interesa aprender publicidad para mi emprendimiento.' },
    { direction: 'outbound', content: 'El curso incluye campañas para redes y puedes estudiar a tu ritmo.' },
    { direction: 'inbound', content: 'Y cómo sé que el pago es seguro?' },
    { direction: 'outbound', content: 'El pago se procesa con Stripe.' },
  ] },
  { id: 'candidate-postcall-chat-checkout', version: 'candidate-v219', text: ['Mejor seguimos por acá, ya tengo los datos listos. Cómo pago?'], course: 'publicidad-en-redes-sociales', stage: 'course_selected', preference: 'call', lastCall: {
    call_id: '00000000-0000-4000-8000-000000000008', result: 'buzon_de_voz', ended_at: '2026-12-08T11:00:00.000Z', announced_to_customer: false,
  }, history: [
    { direction: 'inbound', content: 'Me interesa el curso para promocionar mi negocio.' },
    { direction: 'outbound', content: 'La llamada llegó al buzón de voz. Podemos seguir por aquí si te sirve.' },
  ] },
];

function baseContext(item: ReplayCase): AgentAContextV1 {
  const selected = item.course ? courses.find(course => course.code === item.course)! : null;
  const context = {
    schema_version: 1 as const,
    turn: {
      batch_messages: item.text.map((text, index) => ({ id: `synthetic-${item.id}-${index + 1}`, text })),
      recent_turns: (item.history ?? []).map((turn, index) => ({ id: `history-${item.id}-${index + 1}`, ...turn })),
      input_capability: { status: 'understood' as const, unavailable_message_count: 0 },
    },
    continuity: {
      assistant_has_spoken: (item.history ?? []).some(turn => turn.direction === 'outbound'),
      first_name_status: 'missing' as const,
      last_agent_reply: (item.history ?? []).filter(turn => turn.direction === 'outbound').at(-1)?.content ?? null,
      ...(item.id === 'candidate-proactive-opening' ? { opening_reply: 2 as const } : {}),
    },
    customer: { display_name: null, memories: [] },
    identity: { advisor_name: 'Emma', academy_name: 'Studyx', website: null, instagram: null },
    commercial_state: {
      selected_offering_code: selected?.code ?? null,
      selected_payment_plan: null,
      stage: item.stage ?? (selected ? 'course_selected' as const : 'exploring' as const),
      call_preference: item.preference ?? 'unknown' as const,
      call_offer_status: 'not_offered' as const,
      call_offer_count: item.callCount ?? 0 as const,
      awaiting_reply: 'none' as const,
      payment_reported: false,
      ...(item.lastCall ? { last_call_result: item.lastCall } : {}),
      ...(item.id.includes('recommendation-indecision') ? { sales_profile: {
        objective: [{ key: 'business_goal', value: 'trabajar por mi cuenta', source_quote: 'trabajar por mi cuenta' }],
        experience: [], tentative_interest: [], objections: [], constraints: [], preferences: [], timeline: [], contact_preference: [],
        selected_course: null, call_preference: 'unknown' as const, active_promotion: null, bonus_courses: [], missing_data: [],
        next_allowed_effects: [], retention_used: null,
      } } : {}),
    },
    catalog: {
      selected_offering: selected ? {
        code: selected.code, display_name: selected.display_name, area_code: selected.area_code,
        facts: [{ id: selected.fact_id, kind: 'offering_name' as const, value: selected.display_name }],
      } : null,
      available_offerings: courses,
      areas: [
        { code: 'diseno', fact_id: 'area:diseno:name:v1', display_name: 'Diseño' },
        { code: 'oficios', fact_id: 'area:oficios:name:v1', display_name: 'Oficios' },
        { code: 'marketing', fact_id: 'area:marketing:name:v1', display_name: 'Marketing' },
      ],
      candidate_offerings: [],
      resolution: selected ? 'exact' as const : 'no_catalog_intent' as const,
      payment_plans: selected ? [
        { code: 'monthly_12' as const, fact_id: `payment:${selected.code}:monthly_12:label:v1`, label: '12 pagos mensuales de USD 30' },
        { code: 'monthly_6' as const, fact_id: `payment:${selected.code}:monthly_6:label:v1`, label: '6 pagos mensuales de USD 60' },
        { code: 'one_time' as const, fact_id: `payment:${selected.code}:one_time:label:v1`, label: 'Pago único de USD 360' },
      ] : [],
    },
    capabilities: {
      may_reply: true,
      may_offer_call: (item.callCount ?? 0) < 2 && item.preference !== 'chat',
      may_request_call_now: false,
      may_present_payment_options: Boolean(selected),
      may_send_payment_link: false,
      authorized_payment_plan: null,
      intake_status: 'known' as const,
      intake_missing: ['nombre' as const, 'apellido' as const, 'correo' as const, 'telefono' as const],
      required_contact_fields: { call: ['nombre' as const, 'apellido' as const, 'correo' as const], payment: [], identity: [] },
      call_contact_requirements: [],
      call_execution: { next_step: 'none' as const, request_call_now_authorized: false },
    },
  };
  return AgentAContextV1Schema.parse(context);
}

function readHistoricalFile(revision: string, file: string): string {
  return execFileSync('git', ['show', `${revision}:${file}`], { encoding: 'utf8' });
}

function historicalBaselineInstructions(currentInstructions: string): string {
  const oldPrompt = readHistoricalFile('8012532', 'docs/prompts/studyx-agent-a-canonical.md').trim();
  const generated = readHistoricalFile('8012532', 'botpress-agent/src/prompts/studyx-agent-a-canonical.generated.ts');
  const version = generated.match(/STUDYX_AGENT_A_CANONICAL_PROMPT_VERSION\s*=\s*'([^']+)'/u)?.[1];
  const oldBrain = readHistoricalFile('8012532', 'botpress-agent/src/prompts/agent-a-brain-v1.ts');
  const oldPreamble = oldBrain.match(/const EXECUTION_PREAMBLE = `([\s\S]*?)`;/u)?.[1];
  if (!version || !oldPreamble) throw new Error('BASELINE_PROMPT_SOURCE_UNAVAILABLE');
  let result = currentInstructions;
  const moveStart = result.indexOf('\n<move_semantics>');
  if (moveStart < 0) throw new Error('BRAIN_INSTRUCTION_BOUNDARY_UNAVAILABLE');
  result = `${oldPreamble}${result.slice(moveStart)}`;
  const block = /<canonical_sales_behavior version="[^"]+">\n[\s\S]*?\n<\/canonical_sales_behavior>/u;
  if (!block.test(result)) throw new Error('CANONICAL_PROMPT_BOUNDARY_UNAVAILABLE');
  return result.replace(block, `<canonical_sales_behavior version="${version}">\n${oldPrompt}\n</canonical_sales_behavior>`);
}

function historicalCallReminder(context: AgentAContextV1): string {
  const state = context.commercial_state;
  if (!context.capabilities.may_offer_call || state.call_offer_count >= 2) {
    return '\nNo hagas una invitación proactiva en messages ni en call_offer. Mantén la atención de solicitudes explícitas y la coordinación de llamadas ya aceptadas.';
  }
  const opening = context.continuity?.opening_reply && state.call_offer_count === 0;
  if (state.stage === 'exploring' && !state.selected_offering_code && !context.catalog.selected_offering
    && !state.sales_profile?.objective.length && !state.sales_profile?.tentative_interest.length) {
    return '\nPrimero identifica el interés. Si el cliente aún no indicó ningún área, curso u objetivo concreto, call_offer=null y no menciones llamadas en messages. Pedir opciones o expresar dudas generales no identifica un interés. Haz una sola pregunta de orientación. Respeta un pedido directo de llamada.'
      + (opening ? ' Solo si ahora concreta lo que busca, aplica Primer intercambio con un lead nuevo.' : '');
  }
  return opening
    ? '\nAplica «Primer intercambio con un lead nuevo». Si ya sabes qué busca y no hay excepciones, responde en messages sin preguntas ni invitaciones. En call_offer ofrece seguir asesorándolo por teléfono sobre ese tema, con una sola pregunta natural. No pidas datos ni ejecutes una llamada por iniciativa propia.'
    : '\nAplica «Dudas persistentes» de Llamadas al historial y al mensaje actual. Si sigue dudando tras tratar su preocupación, incluso con una respuesta breve de indecisión, responde en messages sin mencionar llamadas ni hacer preguntas y ofrece hablar sólo en call_offer. Respeta las excepciones de esa sección.';
}

function offlineProposal() {
  return {
    schema_version: 1,
    move: { schema_version: 1, move: 'ask_course_information', secondary_moves: [], vetoes: [], course_reference: null, confidence: 0.8 },
    response: { messages: ['Gracias por contarme. Qué te gustaría aprender primero?'], call_offer: null },
    proposed_action: { type: 'none' },
    course_mentions: [], used_fact_ids: [], used_memory_ids: [], memory_candidates: [], profile_updates: [], profile_requests: [], repair_of: null,
    turn_reasoning: { phase: 'discover', customer_now: 'Comparte su interés', already_said: '', customer_goal: '', next_step: 'discover' },
  };
}

function loadKey(): string | null {
  const envKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (envKey) return envKey;
  const file = process.env.STUDYX_NATURAL_SALES_KEY_FILE?.trim();
  if (!file) return null;
  const secrets = parseEnv(readFileSync(file, 'utf8'));
  return secrets.DEEPSEEK_API_KEY?.trim() || null;
}

async function main() {
  const live = process.argv.includes('--live');
  const dryRun = process.argv.includes('--dry-run') || !live;
  if (live && dryRun) throw new Error('CHOOSE_ONE_MODE');
  if (live && !loadKey()) throw new Error('DEVELOPMENT_DEEPSEEK_KEY_NOT_AVAILABLE');
  if (cases.length > MAX_PROVIDER_REQUESTS) throw new Error('CASE_COUNT_EXCEEDS_GLOBAL_PROVIDER_CAP');
  const manifest = {
    schema_version: 1,
    source_commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    prompt_version: STUDYX_AGENT_A_CANONICAL_PROMPT_VERSION,
    brain_version: AGENT_A_BRAIN_PROMPT_VERSION,
    model: MODEL,
    mode: live ? 'live' : 'dry_run',
    maximum_provider_requests: MAX_PROVIDER_REQUESTS,
    planner_enabled: false,
    baseline_scope: 'controlled canonical prompt, execution preamble and invitation reminder from 8012532; shared current contracts and synthetic contexts',
    resolver_effects: 'not_executed',
    provider_url_allowlist: ['https://api.deepseek.com/responses'],
    cases: cases.map(({ id, version, text, history }) => ({ id, version, customer_messages: text, history: history ?? [] })),
    results: [] as unknown[],
  };
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const originalFetch = globalThis.fetch;
  let totalRequests = 0;
  for (const item of cases) {
    const context = baseContext(item);
    const records: { request_body?: unknown; provider_response?: unknown; error?: string; provider_requests: number } = { provider_requests: 0 };
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const target = new URL(input instanceof Request ? input.url : String(input));
      if (target.origin !== 'https://api.deepseek.com' || target.pathname !== '/responses') throw new Error('PROVIDER_ORIGIN_BLOCKED');
      if (totalRequests >= MAX_PROVIDER_REQUESTS || records.provider_requests >= 1) throw new Error('PROVIDER_REQUEST_LIMIT');
      totalRequests += 1;
      records.provider_requests += 1;
      const request = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (item.version === 'baseline-v218-v127') {
        request.instructions = historicalBaselineInstructions(String(request.instructions ?? ''));
        request.input = `${String(request.input ?? '')}${historicalCallReminder(context)}`;
      }
      records.request_body = request;
      if (!live) {
        const response = { output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(offlineProposal()) }] }] };
        records.provider_response = response;
        return new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      const response = await originalFetch(input, {
        ...init,
        body: JSON.stringify(request),
        headers: { ...(init?.headers as Record<string, string> ?? {}), authorization: `Bearer ${loadKey()}` },
      });
      records.provider_response = await response.clone().json().catch(() => ({ parse_error: true }));
      return response;
    };
    try {
      const generated = await generateDeepSeekAgentATurnProposalV1({
        context,
        apiKey: live ? loadKey()! : 'dry-run-no-secret',
        model: MODEL,
        signal: AbortSignal.timeout(30_000),
        commercial_planning: false,
        on_provider_request: () => {
          if (totalRequests >= MAX_PROVIDER_REQUESTS || records.provider_requests >= 1) throw new Error('PROVIDER_REQUEST_LIMIT');
        },
      });
      const resolved = await resolveAgentAPlannerlessProposalV2({
        initial: generated,
        context,
        repair_enabled: false,
        semantic_rejections: 'advisory',
        rejection_id: ZERO_UUID,
        repair: async () => { throw new Error('REPAIR_DISABLED_IN_PERSONALITY_REPLAY'); },
      });
      const result = {
        id: item.id,
        version: item.version,
        request_body: records.request_body,
        provider_response: records.provider_response ?? { proposal: generated.proposal, usage: generated.token_usage ?? null },
        effective_proposal: resolved.effective.proposal,
        local_rejection_codes: resolved.rejection?.rejections.map(value => `${value.code}:${value.subject}`) ?? [],
        model_requests: records.provider_requests,
        dry_run_stub: !live,
      };
      manifest.results.push(result);
    } catch (error) {
      records.error = error instanceof Error ? error.message : String(error);
      manifest.results.push({ id: item.id, version: item.version, ...records, dry_run_stub: !live });
    }
    globalThis.fetch = originalFetch;
  }
  globalThis.fetch = originalFetch;
  const total = manifest.results.reduce<number>((sum, result) => sum + Number((result as { model_requests?: number; provider_requests?: number }).model_requests ?? (result as { provider_requests?: number }).provider_requests ?? 0), 0);
  if (total > MAX_PROVIDER_REQUESTS) throw new Error('GLOBAL_PROVIDER_REQUEST_CAP_EXCEEDED');
  const output = path.join(OUTPUT_DIR, live ? 'personality-replay-live.json' : 'personality-replay-dry-run.json');
  writeFileSync(output, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({ output, mode: manifest.mode, current_prompt_version: manifest.prompt_version,
    current_brain_version: manifest.brain_version, attempted_provider_requests: total, cap: MAX_PROVIDER_REQUESTS,
    scenarios: manifest.results.length, failed: manifest.results.filter(value => 'error' in (value as object)).length }));
}

void main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
