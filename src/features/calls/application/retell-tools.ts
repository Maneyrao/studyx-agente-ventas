import { z } from 'zod';
import type { CallStore } from '../ports/call-store';
import {
  RetellCallCorrelationError,
  type RetellToolCallCorrelationStore,
} from '../ports/retell-call-correlation-store';
import type { BusinessContextStore } from '@/features/orchestration/ports/business-context-store';
import {
  buildBusinessContextView,
  buildCatalogIndexView,
  DEFAULT_BUSINESS_CONTEXT_LIMITS,
} from '@/features/orchestration/domain/business-context';
import { sanitizeRetrievedText } from '@/features/orchestration/domain/retrieved-context';
import { verifyRetellSignature } from '../adapters/retell-lifecycle';
import { recordCallEvent } from './record-call-event';
import type { PaymentPlanCode } from '@/features/payments/domain/payment-link';
import { constantTimeSecretEqual } from '@/lib/security/shared-secret';
import { logger } from '@/lib/observability/structured-log';
import type { CallEvent } from '@/lib/contracts/call-event';
import type { CallProjection } from '../domain/call-state';

export type RetellPaymentPlanRequest = PaymentPlanCode | 'cuotas';

export type RetellP0ToolName =
  | 'consultar_curso'
  | 'consultar_oferta'
  | 'guardar_datos_contacto'
  | 'registrar_resultado';

export type RetellOrchestrationToolName =
  | 'enviar_link_pago'
  | 'verificar_pago'
  | 'enviar_material'
  | 'derivar_a_asesor_humano'
  | 'agendar_seguimiento';

export type RetellToolName = RetellP0ToolName | RetellOrchestrationToolName;

export interface RetellOrchestrationStore {
  readCourseBonusPromotion?(input: {
    readonly callId: string;
    readonly contactId: string;
    readonly conversationId: string;
    readonly workspaceSlug: string;
    readonly course: string;
  }): Promise<{
    readonly promotionCode: string;
    readonly promotionCycleId?: string;
    readonly offerVersion?: number;
    readonly bonusOfferings: ReadonlyArray<{ readonly code: string; readonly displayName: string }>;
  } | null>;
  recordConfirmedSelection(input: {
    readonly callId: string;
    readonly contactId: string;
    readonly conversationId: string;
    readonly workspaceSlug: string;
    readonly course?: string;
    readonly paymentPlan?: string;
  }): Promise<{
    readonly recorded: boolean;
    readonly reason?: string;
  }>;
  recordAnalyzedResult(input: {
    readonly event: CallEvent;
    readonly callId: string;
    readonly contactId: string;
    readonly conversationId: string;
    readonly workspaceSlug: string;
    readonly course?: string;
    readonly paymentPlan?: string;
  }): Promise<{
    readonly recorded: boolean;
    readonly reason?: string;
    readonly projection?: CallProjection;
  }>;
  requestAgentAPaymentLink(input: {
    readonly callId: string;
    readonly contactId: string;
    readonly conversationId: string;
    readonly workspaceSlug: string;
    readonly course: string;
    readonly paymentPlan: RetellPaymentPlanRequest;
    readonly promotionCode?: string;
    readonly promotionCycleId?: string;
    readonly acceptedOfferVersion?: number;
    readonly acceptPromotion?: boolean;
    readonly promotionalCourses?: readonly string[];
  }): Promise<{
    readonly sent: boolean;
    readonly reference: string | null;
    readonly channel?: 'telegram' | 'whatsapp' | null;
    readonly reason?: string;
  }>;
  verifyPayment(input: {
    readonly callId: string;
    readonly contactId: string;
    readonly workspaceSlug: string;
    readonly reference?: string;
  }): Promise<
    | { readonly found: true; readonly state: string }
    | { readonly found: false; readonly reason?: string }
  >;
  sendMaterial(input: {
    readonly callId: string;
    readonly contactId: string;
    readonly conversationId: string;
    readonly workspaceSlug: string;
    readonly type: 'catalogo' | 'temario' | 'testimonios' | 'acceso_campus' | 'comprobante';
    readonly course?: string;
  }): Promise<{
    readonly sent: boolean;
    readonly reference: string | null;
    readonly channel?: 'telegram' | 'whatsapp' | null;
    readonly reason?: string;
  }>;
  requestHumanHandoff(input: {
    readonly callId: string;
    readonly contactId: string;
    readonly workspaceSlug: string;
    readonly reason: 'pedido_explicito' | 'reclamo' | 'alumno_existente' | 'caso_fuera_de_alcance' | 'cierre_complejo';
    readonly detail: string;
    readonly urgency: 'alta' | 'normal';
  }): Promise<{ readonly requestId: string; readonly available: boolean | null }>;
  scheduleFollowup(input: {
    readonly callId: string;
    readonly contactId: string;
    readonly workspaceSlug: string;
    readonly whenText: string;
    readonly channel: 'llamada' | 'whatsapp';
    readonly reason: string;
    readonly confirmedByCustomer?: boolean;
  }): Promise<{
    readonly requestId: string;
    readonly scheduledAt: string | null;
    readonly needsResolution: boolean;
    readonly whenText: string;
    readonly channel: 'llamada' | 'whatsapp';
    readonly reason: string;
    readonly executable?: boolean;
  }>;
}

export interface RetellContactToolStore {
  saveCorrelatedContact(input: {
    readonly callId: string;
    readonly workspaceSlug: string;
    readonly nombre?: string;
    readonly apellido?: string;
    readonly email?: string;
    readonly telefonoAlternativo?: string;
    readonly sheets: { readonly spreadsheetId: string; readonly tabName: string } | null;
  }): Promise<{ readonly updated: boolean; readonly projected: boolean;
    readonly rejections?: ReadonlyArray<{ readonly field: string; readonly code: string }> }>;
}

export interface RetellToolTrace {
  start(): Promise<void>;
  reportedCall(providerId: string): void;
  phase(value: 'configuration' | 'authentication' | 'validation' | 'correlation'): void;
  correlated(callId: string, material?: Parameters<RetellOrchestrationStore['sendMaterial']>[0]['type']): Promise<void>;
  delivery(id: string | null): void;
}

export interface RetellToolDependencies {
  readonly trace?: RetellToolTrace;
  readonly apiKey: string;
  /** Direct Retell calls require its signature; Xendra-relayed tools do not. */
  readonly requireRetellSignature?: boolean;
  readonly toolsSecret: string;
  readonly workspaceSlug: string;
  readonly calls: CallStore & RetellToolCallCorrelationStore;
  readonly business: Pick<BusinessContextStore, 'loadCompleteIndex' | 'loadByCode' | 'loadBusinessContext'>;
  readonly contacts: RetellContactToolStore;
  readonly sheets: { readonly spreadsheetId: string; readonly tabName: string } | null;
  readonly orchestration?: RetellOrchestrationStore;
  readonly now?: () => Date;
}

/**
 * Retell sends the accumulated call transcript alongside every in-call tool
 * invocation. A real StudyX call crossed 32 KiB before payment, which made
 * contact capture and payment-link delivery fail with HTTP 413. Keep the
 * boundary finite and aligned with the lifecycle webhook: the strict tool
 * schema still authorizes only the small `args` object and none of the
 * transcript is persisted or returned. Retell sends the accumulated transcript
 * on every tool call, so a ~20-minute call exceeded 256 KiB; 4 MiB stays below
 * the Vercel 4.5 MB request limit.
 */
export const RETELL_TOOL_MAX_BODY_BYTES = 4 * 1_024 * 1_024;

const ToolMetadataSchema = z.object({
  internal_call_id: z.string().uuid().optional(),
  contact_id: z.string().uuid().optional(),
  lead_id: z.string().uuid().optional(),
  conversation_id: z.string().uuid().optional(),
}).passthrough().superRefine((metadata, context) => {
  const contactId = metadata.lead_id ?? metadata.contact_id;
  if (!metadata.internal_call_id && (!contactId || !metadata.conversation_id)) {
    context.addIssue({ code: 'custom', message: 'TOOL_CORRELATION_ID_REQUIRED' });
  }
});

const ToolCallSchema = z.object({
  call_id: z.string().trim().min(1).max(512),
  metadata: ToolMetadataSchema,
}).passthrough();

const SafeNameSchema = z.string().trim().min(1).max(128)
  .regex(/^[\p{L}][\p{L}'’ -]*$/u);
const SafeEmailSchema = z.string().trim().max(254).email();
const SafePhoneSchema = z.string().trim().regex(/^\+[1-9]\d{7,14}$/u);
const CourseTextSchema = z.string().trim().min(1).max(128);
const PromotionCodeSchema = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u);
const PromotionalCoursesSchema = z.array(CourseTextSchema).max(3);
const RETELL_NON_ANALYSIS_RESULT_KEYS = new Set([
  'resultado', 'resumen', 'objeciones', 'proximo_paso', 'nivel_interes', 'curso',
  'curso_seleccionado', 'plan_code', 'cursos_promocionales', 'enviar_resumen_whatsapp',
  'revision',
]);

// A voicemail note is not a commercial analysis. Never infer the missing flags.
const PARTIAL_RESULT_KEYS = new Set([
  'resultado', 'resumen', 'call_summary', 'compromiso_pendiente', 'revision',
  'objeciones', 'proximo_paso', 'nivel_interes', 'curso',
]);
function isPartialCallResult(value: Record<string, unknown>): boolean {
  return (value.resultado === 'buzon_de_voz' || value.resultado === 'corto_la_llamada')
    && value.compromiso_pendiente !== undefined
    && Object.keys(value).every(key => PARTIAL_RESULT_KEYS.has(key));
}

function hasRetellExtendedResultFields(value: Record<string, unknown>): boolean {
  return Object.keys(value).some((key) => !RETELL_NON_ANALYSIS_RESULT_KEYS.has(key));
}

const ToolArgsSchemas = {
  consultar_curso: z.object({
    curso: CourseTextSchema,
    academia: CourseTextSchema.optional(),
  }).strict(),
  consultar_oferta: z.object({
    cursos: z.array(CourseTextSchema).min(1).max(4),
    // Country is correlation context only. Prices still come unchanged from
    // the canonical workspace snapshot; no conversion or localization occurs.
    // Retell can pass either the ISO code supplied by StudyX or the spoken
    // country name captured during the call. Rejecting the latter used to
    // abort an otherwise valid offer lookup even though this field has no
    // authority over prices or payment plans.
    pais: z.string().trim().min(1).max(128).optional(),
  }).strict(),
  guardar_datos_contacto: z.object({
    nombre: SafeNameSchema.optional(),
    apellido: SafeNameSchema.optional(),
    telefono_alternativo: SafePhoneSchema.optional(),
    email: SafeEmailSchema.optional(),
  }).strict().refine(
    (value) => value.nombre !== undefined
      || value.apellido !== undefined
      || value.telefono_alternativo !== undefined
      || value.email !== undefined,
  ),
  registrar_resultado: z.object({
    revision: z.number().int().min(1).max(100).optional(),
    resultado: z.enum([
      'venta_confirmada',
      'link_enviado_sin_pago',
      'seguimiento_agendado',
      'no_interesado',
      'derivado_humano',
      'no_es_buen_momento',
      'no_contactar',
      'ya_es_alumno',
      'no_calificado',
      'buzon_de_voz',
      'corto_la_llamada',
    ]),
    resumen: z.string().trim().min(1).max(2_048).optional(),
    call_summary: z.string().trim().min(1).max(4_096).optional(),
    user_sentiment: z.enum(['positive', 'neutral', 'negative']).optional(),
    objeciones: z.array(z.enum([
      'precio',
      'tiempo',
      'confianza',
      'capacidad_propia',
      'consultar_con_tercero',
      'comparando_opciones',
      'conectividad_o_dispositivo',
      'timing',
      'otra',
    ])).max(8).optional(),
    proximo_paso: z.string().trim().min(1).max(512).optional(),
    nivel_interes: z.enum(['alto', 'medio', 'bajo', 'nulo']).optional(),
    curso: CourseTextSchema.optional(),
    curso_ofrecido: z.string().trim().min(1).max(256).optional(),
    precio_ofrecido: z.string().trim().min(1).max(256).optional(),
    objecion_principal: z.enum([
      'precio', 'tiempo', 'confianza', 'capacidad_propia', 'consultar_con_tercero',
      'comparando_opciones', 'conectividad_o_dispositivo', 'timing', 'otra', 'ninguna',
    ]).optional(),
    email_capturado: SafeEmailSchema.optional(),
    link_pago_enviado: z.boolean().optional(),
    pago_confirmado: z.boolean().optional(),
    pidio_humano: z.boolean().optional(),
    pidio_no_contactar: z.boolean().optional(),
    pregunto_si_es_ia: z.boolean().optional(),
    compromiso_pendiente: z.string().trim().min(1).max(1_024).optional(),
    enviar_resumen_whatsapp: z.boolean().optional(),
    curso_seleccionado: CourseTextSchema.optional(),
    plan_code: z.string().trim().min(1).max(64).optional(),
    cursos_promocionales: PromotionalCoursesSchema.optional(),
  }).strict().refine((value) => value.resumen !== undefined || value.call_summary !== undefined)
    .superRefine((value, context) => {
      const hasExtendedField = hasRetellExtendedResultFields(value);
      if (!hasExtendedField || isPartialCallResult(value)) return;
      for (const key of [
        'objecion_principal', 'nivel_interes', 'link_pago_enviado', 'pago_confirmado',
        'pidio_humano', 'pidio_no_contactar', 'pregunto_si_es_ia',
      ] as const) {
        if (!(key in value) || value[key] === null) {
          context.addIssue({ code: 'custom', message: `COMPLETE_ANALYSIS_FIELD_REQUIRED:${key}`, path: [key] });
        }
      }
    }),
  enviar_link_pago: z.union([
    z.object({
      curso: CourseTextSchema,
      plan_code: z.enum(['monthly_12', 'monthly_6', 'one_time']),
      promotion_code: PromotionCodeSchema.optional(),
      promotion_cycle_id: z.uuid().optional(),
      accepted_offer_version: z.number().int().min(1).max(3).optional(),
      accept_promotion: z.boolean().optional(),
      cursos_promocionales: PromotionalCoursesSchema.optional(),
    }).strict(),
    z.object({
      cursos: z.array(CourseTextSchema).length(1),
      plan: z.enum(['contado', 'cuotas']),
      email: SafeEmailSchema.optional(),
      canal: z.enum(['telegram', 'whatsapp']).optional(),
      promotion_code: PromotionCodeSchema.optional(),
      promotion_cycle_id: z.uuid().optional(),
      accepted_offer_version: z.number().int().min(1).max(3).optional(),
      accept_promotion: z.boolean().optional(),
      cursos_promocionales: PromotionalCoursesSchema.optional(),
    }).strict(),
    z.object({
      cursos: z.array(CourseTextSchema).length(1),
      plan_code: z.enum(['monthly_12', 'monthly_6', 'one_time']),
      email: SafeEmailSchema.optional(),
      canal: z.enum(['telegram', 'whatsapp']).optional(),
      promotion_code: PromotionCodeSchema.optional(),
      promotion_cycle_id: z.uuid().optional(),
      accepted_offer_version: z.number().int().min(1).max(3).optional(),
      accept_promotion: z.boolean().optional(),
      cursos_promocionales: PromotionalCoursesSchema.optional(),
    }).strict(),
  ]),
  verificar_pago: z.object({
    referencia_pago: z.string().trim().max(255).optional().transform((value) => value || undefined),
  }).strict(),
  enviar_material: z.object({
    tipo: z.enum(['catalogo', 'temario', 'testimonios', 'acceso_campus', 'comprobante']),
    curso: CourseTextSchema.optional(),
  }).strict(),
  derivar_a_asesor_humano: z.object({
    motivo: z.enum(['pedido_explicito', 'reclamo', 'alumno_existente', 'caso_fuera_de_alcance', 'cierre_complejo']),
    detalle: z.string().trim().min(1).max(2_048),
    urgencia: z.enum(['alta', 'normal']).optional(),
  }).strict(),
  agendar_seguimiento: z.object({
    cuando: z.string().max(512).refine((value) => value.trim().length > 0),
    canal: z.enum(['llamada', 'whatsapp']),
    motivo: z.string().trim().min(1).max(2_048),
    confirmado_por_cliente: z.literal(true).optional(),
  }).strict(),
} as const;

type ParsedEnvelope<Name extends RetellToolName> = {
  readonly name: Name;
  readonly call: z.infer<typeof ToolCallSchema>;
  readonly args: z.infer<(typeof ToolArgsSchemas)[Name]>;
};

type EnvelopeParseResult<Name extends RetellToolName> =
  | { readonly success: true; readonly data: ParsedEnvelope<Name> }
  | {
      readonly success: false;
      readonly issues: ReadonlyArray<{ readonly code: string; readonly path: string }>;
    };

const RETELL_TOOL_FAILURE_MESSAGES: Readonly<Record<string, string>> = {
  INVALID_TOOL_REQUEST: 'Necesito corregir o completar los datos antes de continuar.',
  PAYLOAD_TOO_LARGE: 'La solicitud es demasiado grande para procesarla.',
  COURSE_UNAVAILABLE: 'No pude confirmar ese curso con la información disponible.',
  OFFER_UNAVAILABLE: 'No pude confirmar una oferta vigente para esa selección.',
  PLAN_SELECTION_REQUIRED: 'Necesito saber si prefiere 6 o 12 cuotas antes de enviar el link.',
  PAYMENT_PLAN_UNAVAILABLE: 'Esa forma de pago no está disponible para esta oferta.',
  PAYMENT_LINK_NOT_CONFIGURED: 'El link de pago todavía no está configurado.',
  PAYMENT_LINK_ALREADY_SENT: 'Hay un envío anterior con otros datos. Verifica el paquete vigente antes de indicar qué enlace usar.',
  PAYMENT_LINK_STALE: 'El enlace salió, pero no pude confirmar que siga vigente. No indiques que lo pague hasta verificarlo.',
  PAYMENT_UNAVAILABLE: 'No pude preparar el link de pago en este momento.',
  PAYMENT_NOT_FOUND: 'El pago todavía no figura en el sistema.',
  PAYMENT_NOT_VERIFIED: 'El pago todavía no figura verificado en el sistema.',
  PAYMENT_LINK_NOT_VERIFIED: 'El envío del link todavía no figura confirmado en el sistema.',
  FOLLOWUP_NOT_VERIFIED: 'El seguimiento todavía no figura agendado en el sistema.',
  RESULT_REVISION_CONFLICT: 'Esa revisión contradice otra ya registrada con el mismo número.',
  RESULT_REVISION_STALE: 'Esa revisión es anterior a otra ya registrada.',
  MATERIAL_UNAVAILABLE: 'No pude encontrar o enviar ese material en este momento.',
  OUTBOUND_UNAVAILABLE: 'No pude entregar el mensaje al canal original.',
  CONTACT_UNAVAILABLE: 'No pude confirmar el contacto asociado a esta llamada.',
  CONTACT_NAME_REQUIRED: 'Antes de enviar el link, pedí y guardá el nombre y apellido del estudiante.',
  CONTACT_EMAIL_REQUIRED: 'Antes de enviar el link, pedí y guardá el correo del estudiante.',
  CONVERSATION_MISMATCH: 'No pude confirmar el chat original asociado a esta llamada.',
  CALL_CORRELATION_NOT_FOUND: 'No pude confirmar esta llamada en el sistema.',
  CALL_CORRELATION_MISMATCH: 'No pude confirmar que esta llamada corresponda al contacto y chat originales.',
  CALL_PROVIDER_ID_CONFLICT: 'No pude confirmar esta llamada en el sistema.',
  CALL_CORRELATION_STATE_INVALID: 'La llamada todavía no está lista para esa acción.',
  TOOL_UNAVAILABLE: 'No pude completar esa acción en este momento.',
  PROMOTIONAL_COURSE_INVALID: 'curso_promocional_invalido',
};

function resultError(code: string, status = 200): Response {
  if (['CHANNEL_SEND_AMBIGUOUS', 'WHATSAPP_SEND_AMBIGUOUS', 'BOTPRESS_SEND_NETWORK_AMBIGUOUS',
    'TELEGRAM_SEND_AMBIGUOUS', 'CONCURRENT_SEND_IN_PROGRESS', 'WHATSAPP_ROUTE_STALE_OR_IN_FLIGHT'].includes(code)) {
    return Response.json({
      ok: false, estado_envio: 'sin_confirmar',
      motivo: 'Todavía no tengo confirmación del envío. Puede haber llegado. No lo repitas ni lo des por fallido.',
      error: { code },
    }, { status });
  }
  if (code === 'PROMOTIONAL_COURSE_INVALID') {
    return Response.json({ ok: false, motivo: 'curso_promocional_invalido' }, { status });
  }
  const motivo = RETELL_TOOL_FAILURE_MESSAGES[code]
    ?? (status === 200 ? 'No pude completar esa acción en este momento.' : undefined);
  return Response.json({
    ok: false,
    ...(motivo === undefined ? {} : { motivo }),
    error: { code },
  }, { status });
}

function hasInvalidPromotionalCourses(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const args = (value as { args?: unknown }).args;
  if (!args || typeof args !== 'object' || Array.isArray(args)
    || !Object.prototype.hasOwnProperty.call(args, 'cursos_promocionales')) return false;
  const courses = (args as { cursos_promocionales?: unknown }).cursos_promocionales;
  return !Array.isArray(courses)
    || courses.length > 3
    || courses.some((course) => !CourseTextSchema.safeParse(course).success);
}

async function readBoundedBody(request: Request): Promise<Uint8Array | null> {
  const declaredLength = request.headers.get('content-length');
  if (declaredLength && /^\d+$/u.test(declaredLength)) {
    const size = Number(declaredLength);
    if (!Number.isSafeInteger(size) || size > RETELL_TOOL_MAX_BODY_BYTES) return null;
  }
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > RETELL_TOOL_MAX_BODY_BYTES) {
        try {
          await reader.cancel();
        } catch {
          // Best effort: the bounded request is already rejected.
        }
        return null;
      }
      chunks.push(chunk.value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function parseEnvelope<Name extends RetellToolName>(
  value: unknown,
  expectedName: Name,
): EnvelopeParseResult<Name> {
  const schema = z.object({
    name: z.literal(expectedName),
    call: ToolCallSchema,
    args: ToolArgsSchemas[expectedName],
  }).strict();
  const parsed = schema.safeParse(value);
  if (parsed.success) {
    return { success: true, data: parsed.data as ParsedEnvelope<Name> };
  }
  return {
    success: false,
    issues: parsed.error.issues.map((issue) => ({
      code: issue.code,
      path: issue.path.map(String).join('.'),
    })),
  };
}

function inputIsUnsafe(value: string): boolean {
  return sanitizeRetrievedText(value, value.length).injection_suspected;
}

const SafeCatalogLabelPattern = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} &'’().,/:+\-\u2010-\u2015]*$/u;
const SafeCatalogCodePattern = /^[a-z0-9][a-z0-9_-]{0,127}$/u;

function normalizedCatalogIdentity(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/gu, ' ');
}

function normalizedAcademyIdentity(value: string): string {
  return normalizedCatalogIdentity(value).replace(/^academia(?: de)?(?: |$)/u, '');
}

function safeCatalogLabel(value: unknown): value is string {
  if (
    typeof value !== 'string'
    || value.length > 128
    || value !== value.trim()
  ) return false;
  const sanitized = sanitizeRetrievedText(value, 128);
  return !sanitized.injection_suspected
    && !sanitized.truncated
    && sanitized.text === value
    && SafeCatalogLabelPattern.test(sanitized.text);
}

function safeCatalogCode(value: unknown): value is string {
  if (typeof value !== 'string' || !SafeCatalogCodePattern.test(value)) return false;
  const semantic = sanitizeRetrievedText(value.replace(/[_-]+/gu, ' '), 128);
  return !semantic.injection_suspected && !semantic.truncated;
}

function rawCatalogIdentitiesAreSafe(raw: {
  readonly offerings: ReadonlyArray<{
    readonly code: unknown;
    readonly display_name: unknown;
    readonly metadata?: Record<string, unknown> | null;
  }>;
}): boolean {
  return raw.offerings.every((offering) => {
    const academy = offering.metadata?.academy;
    const aliases = offering.metadata?.aliases;
    return safeCatalogCode(offering.code)
      && safeCatalogLabel(offering.display_name)
      && (academy === undefined || academy === null || safeCatalogLabel(academy))
      && (aliases === undefined || (
        Array.isArray(aliases)
        && aliases.length <= 12
        && aliases.every(safeCatalogLabel)
      ));
  });
}

function resolveCourseCandidates(
  requestedCourse: string,
  requestedAcademy: string | undefined,
  offerings: ReadonlyArray<{
    code: string;
    display_name: string;
    academy: string | null;
    aliases?: readonly string[];
  }>,
): ReadonlyArray<{ readonly code: string; readonly display_name: string }> {
  if (inputIsUnsafe(requestedCourse) || (requestedAcademy && inputIsUnsafe(requestedAcademy))) {
    return [];
  }
  const courseIdentity = normalizedCatalogIdentity(requestedCourse);
  const academyIdentity = requestedAcademy
    ? normalizedAcademyIdentity(requestedAcademy) || null
    : null;
  const courseMatches = offerings.filter((offering) => {
    if (
      !safeCatalogCode(offering.code)
      || !safeCatalogLabel(offering.display_name)
      || (offering.academy !== null && !safeCatalogLabel(offering.academy))
      || (offering.aliases?.some((alias) => !safeCatalogLabel(alias)) ?? false)
    ) return false;
    const canonicalIdentities = [offering.code, offering.display_name, ...(offering.aliases ?? [])]
      .map(normalizedCatalogIdentity);
    return canonicalIdentities.includes(courseIdentity);
  });
  if (academyIdentity === null) {
    return courseMatches.map(({ code, display_name }) => ({ code, display_name }));
  }
  const matches = courseMatches.filter((offering) => (
    offering.academy !== null && normalizedAcademyIdentity(offering.academy) === academyIdentity
  ));
  // A caller-supplied academy that matches nothing must not hide an otherwise
  // unambiguous course.
  if (matches.length === 0 && courseMatches.length === 1) {
    return courseMatches.map(({ code, display_name }) => ({ code, display_name }));
  }
  return matches.map(({ code, display_name }) => ({ code, display_name }));
}

function resolveCourse(
  requestedCourse: string,
  requestedAcademy: string | undefined,
  offerings: ReadonlyArray<{
    code: string;
    display_name: string;
    academy: string | null;
    aliases?: readonly string[];
  }>,
): string | null {
  const matches = resolveCourseCandidates(requestedCourse, requestedAcademy, offerings);
  return matches.length === 1 ? matches[0].code : null;
}

async function consultCourse(
  args: z.infer<typeof ToolArgsSchemas.consultar_curso>,
  correlation: { readonly callId: string; readonly providerCallId: string },
  dependencies: RetellToolDependencies,
): Promise<Response> {
  const unavailable = (
    reason: 'INDEX_UNAVAILABLE' | 'INDEX_UNSAFE' | 'INDEX_INCOMPLETE'
      | 'NO_CANONICAL_MATCH' | 'DETAIL_UNAVAILABLE' | 'DETAIL_UNSAFE' | 'DETAIL_INCOMPLETE',
    catalogAsOf: string | null = null,
  ): Response => {
    logger.warn({
      event: 'retell.course_lookup.unavailable',
      reason,
      call_id: correlation.callId,
      provider_call_id: correlation.providerCallId,
      requested_course: normalizedCatalogIdentity(args.curso).slice(0, 128),
      requested_academy: args.academia
        ? normalizedCatalogIdentity(args.academia).slice(0, 128)
        : null,
      catalog_as_of: catalogAsOf,
    });
    return resultError('COURSE_UNAVAILABLE');
  };
  const rawIndex = await dependencies.business.loadCompleteIndex(dependencies.workspaceSlug);
  if (!rawIndex) return unavailable('INDEX_UNAVAILABLE');
  if (!rawCatalogIdentitiesAreSafe(rawIndex)) return unavailable('INDEX_UNSAFE', rawIndex.as_of);
  const index = buildCatalogIndexView(rawIndex);
  if (index.injection_suspected_count > 0) return unavailable('INDEX_UNSAFE', rawIndex.as_of);
  if (index.offerings_total !== index.offerings.length) {
    return unavailable('INDEX_INCOMPLETE', rawIndex.as_of);
  }
  const matches = resolveCourseCandidates(args.curso, args.academia, index.offerings);
  if (matches.length > 1) {
    return Response.json({
      ok: false,
      error: { code: 'COURSE_AMBIGUOUS' },
      candidatos: matches.slice(0, 4).map((course) => ({
        codigo: course.code,
        nombre: course.display_name,
      })),
    });
  }
  const code = matches[0]?.code ?? null;
  if (!code) return unavailable('NO_CANONICAL_MATCH', rawIndex.as_of);

  const rawDetail = await dependencies.business.loadByCode(dependencies.workspaceSlug, code);
  if (!rawDetail) return unavailable('DETAIL_UNAVAILABLE', rawIndex.as_of);
  if (!rawCatalogIdentitiesAreSafe(rawDetail)) return unavailable('DETAIL_UNSAFE', rawDetail.as_of);
  const detail = buildBusinessContextView(rawDetail, {
    ...DEFAULT_BUSINESS_CONTEXT_LIMITS,
    maxOfferings: 1,
  });
  const course = detail.offerings.find((candidate) => candidate.code === code);
  if (!course || detail.offerings_truncated > 0 || detail.injection_suspected_count > 0) {
    return unavailable(
      detail.injection_suspected_count > 0 ? 'DETAIL_UNSAFE' : 'DETAIL_INCOMPLETE',
      rawDetail.as_of,
    );
  }
  return Response.json({
    ok: true,
    curso: {
      codigo: course.code,
      nombre: course.display_name,
      academia: course.academy,
      descripcion: course.description,
      resumen_hablado: course.description,
      modalidad: course.modality,
      clases: course.classes,
      modulos: course.modules,
      certificacion: course.certification,
      incluye: course.includes,
    },
  });
}

async function consultOffer(
  args: z.infer<typeof ToolArgsSchemas.consultar_oferta>,
  callId: string,
  identity: { readonly contactId: string; readonly conversationId: string },
  dependencies: RetellToolDependencies,
): Promise<Response> {
  if (args.cursos.length !== 1) return resultError('OFFER_UNAVAILABLE');
  const raw = await dependencies.business.loadBusinessContext(dependencies.workspaceSlug);
  if (!raw || !rawCatalogIdentitiesAreSafe(raw)) return resultError('OFFER_UNAVAILABLE');
  const snapshot = buildBusinessContextView(raw);
  if (
    snapshot.offerings_truncated > 0
    || snapshot.injection_suspected_count > 0
    || snapshot.workspace.payment_options.length === 0
  ) return resultError('OFFER_UNAVAILABLE');
  const code = resolveCourse(args.cursos[0], undefined, snapshot.offerings);
  const course = snapshot.offerings.find((candidate) => candidate.code === code);
  if (!course?.price_assertable || !course.price) return resultError('OFFER_UNAVAILABLE');
  const coherent = snapshot.workspace.payment_options.every((option) => (
    option.total.amount === course.price!.amount
    && option.total.currency === course.price!.currency
  ));
  if (!coherent) return resultError('OFFER_UNAVAILABLE');
  const promotion = dependencies.orchestration?.readCourseBonusPromotion
    ? await dependencies.orchestration.readCourseBonusPromotion({
        callId,
        contactId: identity.contactId,
        conversationId: identity.conversationId,
        workspaceSlug: dependencies.workspaceSlug,
        course: course.code,
      })
    : null;
  return Response.json({
    ok: true,
    oferta: {
      moneda: course.price.currency,
      precio_lista: course.price.amount,
      precio_final: course.price.amount,
      cuotas_texto: snapshot.workspace.payment_options.map((option) => option.label).join('; '),
      ...(promotion ? { promocion: {
        codigo: promotion.promotionCode,
        ...(promotion.promotionCycleId ? {
          promotion_cycle_id: promotion.promotionCycleId,
          offer_version: promotion.offerVersion,
        } : {}),
        cursos_bonificados: promotion.bonusOfferings.map((bonus) => ({
          codigo: bonus.code,
          nombre: bonus.displayName,
        })),
      } } : {}),
    },
  });
}

async function recordResult(
  envelope: ParsedEnvelope<'registrar_resultado'>,
  callId: string,
  identity: { readonly contactId: string; readonly conversationId: string },
  dependencies: RetellToolDependencies,
): Promise<Response> {
  const { args } = envelope;
  const summary = args.call_summary ?? args.resumen!;
  const notes = [
    summary,
    args.proximo_paso ? `Próximo paso: ${args.proximo_paso}` : null,
    args.curso ? `Curso: ${args.curso}` : null,
  ].filter((value): value is string => value !== null).join('\n');
  const partial = isPartialCallResult(args);
  const extended = !partial && hasRetellExtendedResultFields(args);
  // A later full tool result must not collide with the provisional note.
  const eventKey = `retell:${partial ? 'partial' : 'tool'}:call_analyzed:${envelope.call.call_id}`;
  const event: CallEvent = {
    schema_version: 1,
    event_id: args.revision === undefined ? eventKey : `${eventKey}:revision:${args.revision}`,
    call_id: callId,
    event_type: 'analyzed',
    sequence: 3,
    occurred_at: (dependencies.now?.() ?? new Date()).toISOString(),
    provider: 'retell',
    payload: {
      event_type: 'analyzed',
      ...(args.revision === undefined ? {} : { revision: args.revision }),
      ...(args.curso_seleccionado === undefined && args.plan_code === undefined
        ? {}
        : { agreement: {
            ...(args.curso_seleccionado === undefined ? {} : { course: args.curso_seleccionado }),
            ...(args.plan_code === undefined ? {} : { payment_plan: args.plan_code }),
          } }),
      analysis: {
        result: args.resultado,
        nivel_interes: args.nivel_interes === 'nulo' ? null : (args.nivel_interes ?? null),
        objecion: args.objeciones?.join(', ') ?? null,
        notas: notes,
        ...(args.enviar_resumen_whatsapp === undefined
          ? {}
          : { enviar_resumen_whatsapp: args.enviar_resumen_whatsapp }),
        ...(partial ? { compromiso_pendiente: args.compromiso_pendiente } : {}),
        ...(extended ? {
          resultado: args.resultado,
          ...(args.call_summary === undefined ? {} : { call_summary: args.call_summary }),
          ...(args.user_sentiment === undefined ? {} : { user_sentiment: args.user_sentiment }),
          ...(args.curso_ofrecido === undefined ? {} : { curso_ofrecido: args.curso_ofrecido }),
          ...(args.precio_ofrecido === undefined ? {} : { precio_ofrecido: args.precio_ofrecido }),
          ...(args.objecion_principal === undefined ? {} : { objecion_principal: args.objecion_principal }),
          ...(args.nivel_interes === undefined ? {} : { nivel_interes: args.nivel_interes }),
          ...(args.email_capturado === undefined ? {} : { email_capturado: args.email_capturado }),
          ...(args.link_pago_enviado === undefined ? {} : { link_pago_enviado: args.link_pago_enviado }),
          ...(args.pago_confirmado === undefined ? {} : { pago_confirmado: args.pago_confirmado }),
          ...(args.pidio_humano === undefined ? {} : { pidio_humano: args.pidio_humano }),
          ...(args.pidio_no_contactar === undefined ? {} : { pidio_no_contactar: args.pidio_no_contactar }),
          ...(args.pregunto_si_es_ia === undefined ? {} : { pregunto_si_es_ia: args.pregunto_si_es_ia }),
          ...(args.compromiso_pendiente === undefined ? {} : { compromiso_pendiente: args.compromiso_pendiente }),
        } : {}),
        ...(args.cursos_promocionales === undefined
          ? {}
          : { cursos_promocionales: args.cursos_promocionales }),
      },
    },
  };
  let projection: CallProjection;
  if (args.curso_seleccionado !== undefined || args.plan_code !== undefined) {
    if (!dependencies.orchestration) return resultError('TOOL_UNAVAILABLE');
    const recorded = await dependencies.orchestration.recordAnalyzedResult({
      event,
      callId,
      contactId: identity.contactId,
      conversationId: identity.conversationId,
      workspaceSlug: dependencies.workspaceSlug,
      ...(args.curso_seleccionado === undefined ? {} : { course: args.curso_seleccionado }),
      ...(args.plan_code === undefined ? {} : { paymentPlan: args.plan_code }),
    });
    if (!recorded.recorded || !recorded.projection) {
      return resultError(recorded.reason ?? 'TOOL_UNAVAILABLE');
    }
    projection = recorded.projection;
    try {
      await dependencies.contacts.saveCorrelatedContact({
        callId,
        workspaceSlug: dependencies.workspaceSlug,
        sheets: dependencies.sheets,
      });
    } catch {
      logger.warn({
        event: 'retell.result.contact_projection_failed',
        call_id: callId,
        provider_call_id: envelope.call.call_id,
      });
    }
  } else {
    projection = (await recordCallEvent(event, { store: dependencies.calls })).projection;
  }
  if (args.resultado === 'venta_confirmada' && projection.result !== 'venta_confirmada') {
    return resultError('PAYMENT_NOT_VERIFIED');
  }
  if (args.resultado === 'link_enviado_sin_pago' && projection.result !== 'link_enviado_sin_pago') {
    return resultError('PAYMENT_LINK_NOT_VERIFIED');
  }
  if (args.resultado === 'seguimiento_agendado' && projection.result !== 'seguimiento_agendado') {
    return resultError('FOLLOWUP_NOT_VERIFIED');
  }
  return Response.json({ ok: true, recorded: true });
}

function orchestrationError(dependencies: RetellToolDependencies): Response {
  void dependencies;
  return resultError('TOOL_UNAVAILABLE');
}

async function runOrchestrationTool(
  envelope: ParsedEnvelope<RetellOrchestrationToolName>,
  callId: string,
  identity: { readonly contactId: string; readonly conversationId: string },
  dependencies: RetellToolDependencies,
): Promise<Response> {
  const store = dependencies.orchestration;
  if (!store) return orchestrationError(dependencies);
  const common = {
    callId,
    contactId: identity.contactId,
    workspaceSlug: dependencies.workspaceSlug,
  };
  if (envelope.name === 'enviar_link_pago') {
    const args = envelope.args as z.infer<typeof ToolArgsSchemas.enviar_link_pago>;
    const canonicalCourse = 'curso' in args ? args.curso : args.cursos[0];
    const result = await store.requestAgentAPaymentLink({
      ...common,
      conversationId: identity.conversationId,
      course: canonicalCourse,
      paymentPlan: 'plan_code' in args
        ? args.plan_code
        : args.plan === 'contado' ? 'one_time' : 'cuotas',
      ...(args.promotion_code === undefined ? {} : { promotionCode: args.promotion_code }),
      ...(args.promotion_cycle_id === undefined ? {} : { promotionCycleId: args.promotion_cycle_id }),
      ...(args.accepted_offer_version === undefined ? {} : { acceptedOfferVersion: args.accepted_offer_version }),
      ...(args.accept_promotion === undefined ? {} : { acceptPromotion: args.accept_promotion }),
      ...(args.cursos_promocionales === undefined
        ? {}
        : { promotionalCourses: args.cursos_promocionales }),
    });
    dependencies.trace?.delivery(result.reference);
    return result.sent
      ? Response.json({
          ok: true,
          enviado: true, canal: result.channel, referencia: result.reference,
          pago: { enviado: true, canal: result.channel, referencia: result.reference },
        })
      : resultError(result.reason ?? 'PAYMENT_UNAVAILABLE');
  }
  if (envelope.name === 'verificar_pago') {
    const args = envelope.args as z.infer<typeof ToolArgsSchemas.verificar_pago>;
    const result = await store.verifyPayment({
      ...common,
      ...(args.referencia_pago === undefined ? {} : { reference: args.referencia_pago }),
    });
    if (!result.found) return resultError(result.reason ?? 'PAYMENT_NOT_FOUND');
    return Response.json({
      ok: true,
      pago: {
        estado: paymentStateForAgentB(result.state),
        estado_backend: result.state,
      },
    });
  }
  if (envelope.name === 'enviar_material') {
    const args = envelope.args as z.infer<typeof ToolArgsSchemas.enviar_material>;
    const result = await store.sendMaterial({
      ...common,
      conversationId: identity.conversationId,
      type: args.tipo,
      ...(args.curso === undefined ? {} : { course: args.curso }),
    });
    dependencies.trace?.delivery(result.reference);
    return result.sent
      ? Response.json({
          ok: true,
          enviado: true,
          canal: result.channel,
          referencia: result.reference,
          material: { enviado: true, canal: result.channel, referencia: result.reference },
        })
      : resultError(result.reason ?? 'MATERIAL_UNAVAILABLE');
  }
  if (envelope.name === 'derivar_a_asesor_humano') {
    const args = envelope.args as z.infer<typeof ToolArgsSchemas.derivar_a_asesor_humano>;
    const result = await store.requestHumanHandoff({
      ...common,
      reason: args.motivo,
      detail: args.detalle,
      urgency: args.urgencia ?? 'normal',
    });
    return Response.json({
      ok: true,
      disponible: result.available,
      referencia: result.requestId,
      derivacion: { creada: true, referencia: result.requestId, disponible: result.available },
    });
  }
  const args = envelope.args as z.infer<typeof ToolArgsSchemas.agendar_seguimiento>;
  const result = await store.scheduleFollowup({
    ...common,
    whenText: args.cuando,
    channel: args.canal,
    reason: args.motivo,
    ...(args.confirmado_por_cliente ? { confirmedByCustomer: true } : {}),
  });
  const confirmed = result.executable === true;
  return Response.json({
    ok: true,
    seguimiento: {
      agendado: confirmed,
      confirmado: confirmed,
      referencia: result.requestId,
      cuando: result.whenText,
      canal: result.channel,
      motivo: result.reason,
      needs_resolution: result.needsResolution,
      ...(confirmed && result.scheduledAt ? {
        programado_para: result.scheduledAt, fecha_hora_legible: result.scheduledAt,
      } : args.confirmado_por_cliente ? { motivo_no_confirmado: 'AGENDA_AUTOMATICA_NO_DISPONIBLE' } : {}),
    },
  });
}

function paymentStateForAgentB(state: string): string {
  if (state === 'paid') return 'pagado';
  if (state === 'failed') return 'fallido';
  if (state === 'expired') return 'expirado';
  if (state === 'refunded') return 'reembolsado';
  return 'pendiente';
}

export async function handleRetellToolRequest(
  request: Request,
  expectedName: RetellToolName,
  dependencies: RetellToolDependencies,
): Promise<Response> {
  dependencies.trace?.phase('authentication');
  if (!constantTimeSecretEqual(
    request.headers.get('x-studyx-tools-secret'),
    dependencies.toolsSecret,
  )) return resultError('UNAUTHORIZED', 401);

  const requireRetellSignature = dependencies.requireRetellSignature ?? true;
  const nowMs = (dependencies.now?.() ?? new Date()).getTime();
  const signature = request.headers.get('x-retell-signature');
  if (requireRetellSignature) {
    const signatureMatch = signature
      ? /^v=(\d+),d=([0-9a-f]{64})$/u.exec(signature)
      : null;
    const signatureTimestamp = signatureMatch ? Number(signatureMatch[1]) : Number.NaN;
    if (
      dependencies.apiKey.length === 0
      || !signatureMatch
      || !Number.isSafeInteger(signatureTimestamp)
      || Math.abs(nowMs - signatureTimestamp) > 300_000
    ) return resultError('UNAUTHORIZED', 401);
  }

  const body = await readBoundedBody(request);
  if (!body) {
    dependencies.trace?.phase('validation');
    return resultError('PAYLOAD_TOO_LARGE', 413);
  }
  if (
    requireRetellSignature
    && !verifyRetellSignature({
      rawBody: body,
      signature,
      apiKey: dependencies.apiKey,
      nowMs,
    })
  ) return resultError('UNAUTHORIZED', 401);

  dependencies.trace?.phase('validation');
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as unknown;
  } catch {
    return resultError('INVALID_TOOL_REQUEST');
  }
  // Only after authentication. This hint is never used to authorize or attach a call.
  const reportedId = (raw as { call?: { call_id?: unknown } } | null)?.call?.call_id;
  if (typeof reportedId === 'string' && reportedId.length <= 512) dependencies.trace?.reportedCall(reportedId.trim());
  if (
    (expectedName === 'enviar_link_pago' || expectedName === 'registrar_resultado')
    && hasInvalidPromotionalCourses(raw)
  ) return resultError('PROMOTIONAL_COURSE_INVALID');
  const parsedEnvelope = parseEnvelope(raw, expectedName);
  if (!parsedEnvelope.success) {
    logger.warn({
      event: 'retell.tool.invalid_request',
      expected_tool: expectedName,
      issues: parsedEnvelope.issues,
    });
    return resultError('INVALID_TOOL_REQUEST');
  }
  const envelope = parsedEnvelope.data;
  dependencies.trace?.phase('correlation');
  let callId: string;
  let contactId: string;
  let conversationId: string;
  try {
    const correlation = await dependencies.calls.resolveRetellToolCall({
      providerCallId: envelope.call.call_id,
      metadata: {
        ...(envelope.call.metadata.internal_call_id
          ? { internalCallId: envelope.call.metadata.internal_call_id }
          : {}),
        ...(envelope.call.metadata.lead_id ?? envelope.call.metadata.contact_id
          ? { contactId: envelope.call.metadata.lead_id ?? envelope.call.metadata.contact_id }
          : {}),
        ...(envelope.call.metadata.conversation_id
          ? { conversationId: envelope.call.metadata.conversation_id }
          : {}),
      },
      workspaceSlug: dependencies.workspaceSlug,
    });
    callId = correlation.callId;
    contactId = correlation.contactId;
    conversationId = correlation.conversationId;
  } catch (error) {
    if (error instanceof RetellCallCorrelationError) {
      logger.warn({
        event: 'retell.tool.correlation_rejected',
        tool: expectedName,
        provider_call_id: envelope.call.call_id,
        has_internal_call_id: Boolean(envelope.call.metadata.internal_call_id),
        has_contact_id: Boolean(envelope.call.metadata.lead_id ?? envelope.call.metadata.contact_id),
        has_conversation_id: Boolean(envelope.call.metadata.conversation_id),
        error_code: error.code,
      });
      return resultError(error.code);
    }
    logger.error({
      event: 'retell.tool.correlation_rejected',
      tool: expectedName,
      provider_call_id: envelope.call.call_id,
      has_internal_call_id: Boolean(envelope.call.metadata.internal_call_id),
      has_contact_id: Boolean(envelope.call.metadata.lead_id ?? envelope.call.metadata.contact_id),
      has_conversation_id: Boolean(envelope.call.metadata.conversation_id),
      error_code: 'TOOL_UNAVAILABLE',
    });
    return resultError('TOOL_UNAVAILABLE');
  }

  await dependencies.trace?.correlated(callId, expectedName === 'enviar_material'
    ? (envelope.args as z.infer<typeof ToolArgsSchemas.enviar_material>).tipo : undefined);
  const correlation = {
    call_id: callId,
    contact_id: contactId,
    conversation_id: conversationId,
    provider_call_id: envelope.call.call_id,
  };
  logger.info({
    event: 'retell.tool.started',
    tool: expectedName,
    ...correlation,
  });

  try {
    let response: Response;
    if (expectedName === 'consultar_curso') {
      response = await consultCourse(
        envelope.args as z.infer<typeof ToolArgsSchemas.consultar_curso>,
        { callId, providerCallId: envelope.call.call_id },
        dependencies,
      );
    } else if (expectedName === 'consultar_oferta') {
      response = await consultOffer(
        envelope.args as z.infer<typeof ToolArgsSchemas.consultar_oferta>,
        callId,
        { contactId, conversationId },
        dependencies,
      );
    } else if (expectedName === 'guardar_datos_contacto') {
      const args = envelope.args as z.infer<typeof ToolArgsSchemas.guardar_datos_contacto>;
      const saved = await dependencies.contacts.saveCorrelatedContact({
        callId,
        workspaceSlug: dependencies.workspaceSlug,
        ...(args.nombre === undefined ? {} : { nombre: args.nombre }),
        ...(args.apellido === undefined ? {} : { apellido: args.apellido }),
        ...(args.email === undefined ? {} : { email: args.email }),
        ...(args.telefono_alternativo === undefined
          ? {}
          : { telefonoAlternativo: args.telefono_alternativo }),
        sheets: dependencies.sheets,
      });
      response = Response.json({ ok: true, saved: saved.updated, projected: saved.projected,
        ...(saved.rejections?.length ? { rejections: saved.rejections } : {}) });
    } else if ((['enviar_link_pago', 'verificar_pago', 'enviar_material', 'derivar_a_asesor_humano', 'agendar_seguimiento'] as const)
      .includes(expectedName as RetellOrchestrationToolName)) {
      response = await runOrchestrationTool(
        envelope as ParsedEnvelope<RetellOrchestrationToolName>,
        callId,
        { contactId, conversationId },
        dependencies,
      );
    } else {
      response = await recordResult(
        envelope as ParsedEnvelope<'registrar_resultado'>,
        callId,
        { contactId, conversationId },
        dependencies,
      );
    }

    const result = await response.clone().json().catch(() => null) as {
      readonly ok?: unknown;
      readonly error?: { readonly code?: unknown };
    } | null;
    logger.info({
      event: 'retell.tool.completed',
      tool: expectedName,
      ...correlation,
      accepted: result?.ok === true,
      http_status: response.status,
      error_code: typeof result?.error?.code === 'string' ? result.error.code : null,
    });
    return response;
  } catch {
    logger.error({
      event: 'retell.tool.completed',
      tool: expectedName,
      ...correlation,
      accepted: false,
      http_status: 200,
      error_code: 'TOOL_UNAVAILABLE',
    });
    return resultError('TOOL_UNAVAILABLE');
  }
}
