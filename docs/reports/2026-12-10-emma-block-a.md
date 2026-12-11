# Bloque A — interpretación y continuidad de llamadas

Fecha: 2026-12-10. Base: `457624f`. Rama local: `codex/emma-continuidad-a`.

## Alcance y causas comprobadas

Emma conserva la autoridad sobre intención y estrategia. El backend conserva datos, consentimiento, destino, exclusión de llamadas activas, revalidación y ejecución única. No se agregaron regex comerciales ni excepciones de `forbidden_promise` por move o rol.

| Frontera | Antes reproducido sobre 457624f | Después |
|---|---|---|
| Reparación local del resolver | Un candidato válido estructuralmente reconoce `request_call`; la reparación factual clasifica sólo `provide_contact_details` y pierde el pedido. | La reparación del mismo contexto conserva los controles de llamada de la propuesta válida; se revalida completa y no hereda efectos. |
| Agotamiento antes del commit | Tanto «hay alguien que me peuda llamar?» como la versión correcta terminan sin Agent Turn de coordinación; el respaldo reclasifica léxicamente y pierde la lectura del modelo. | Evidencia efímera de `request_call`, ligada a turno/lote/token y mensajes exactos, llega al respaldo operativo existente. Pregunta disponibilidad en `messages`, `call_offer=null`, acción `none`, `conversation_only=true`. |
| Agotamiento del backend | Las rutas Botpress y directa también pierden el pedido tras rechazos autoritativos repetidos. | Ambas convergen al mismo respaldo operativo sin ejecutar la acción rechazada. |
| Reparación de formato | La instrucción técnica suponía siempre invitación proactiva y prohibía pedir datos hasta aceptar. | Distingue coordinación solicitada/aceptada de oferta proactiva; sigue requisitos actuales, correo escrito y disponibilidad; evita repetir teléfono o resumen conocido. |
| Inclusión ambigua y regalo indebido | El detector rechaza ambos; la reparación no explica suficientemente la colisión. | Detector intacto. Feedback identifica «incluido lo de Excel Integral» como beneficio no autorizado y conserva el pedido de llamada; «Excel Integral incluido sin costo» sigue rechazado incluso con rol `paid` y move `request_call`. |
| Pérdida de responsable | `WHATSAPP_ROUTE_NOT_OWNER` como rechazo backend recorría reparación y respaldo. | Termina igual que `WHATSAPP_NEWER_INBOUND`; no genera, reintenta commit ni recupera el turno obsoleto. |
| Llamada existente | La salida activa se excluía incluso para un pedido reconocido; inicialmente se detectó además la barrera de `handoff` durante revisión del líder. | Sólo con evidencia válida del lote y llamada real, informa solicitud registrada/en curso, incluso en `handoff`, sin nueva reserva ni afirmar timbrado/conexión/fallo. Aceptación histórica y fallos ajenos no reabren intake. |

La evidencia recuperada contiene únicamente identidad del turno y lectura conversacional. No contiene acción, disponibilidad, consentimiento ni destino. Cambio de turno/lote/token/mensajes, negativa posterior, preferencia chat, opt-out o pérdida del responsable invalidan su uso. El permiso para llamar sigue requiriendo evidencia actual independiente.

## Reproducción y contraste

Se ejecutaron siete regresiones nuevas contra las fuentes originales de HEAD `457624f`, conservando temporalmente las pruebas nuevas. Resultado: **7 fallidas, 279 omitidas por filtro**. Fallan por pérdida de `request_call` en resolver, ambos pedidos agotados antes del commit, ambas rutas agotadas del backend, feedback de coordinación y tratamiento de owner perdido. Las fuentes modificadas se restauraron inmediatamente en `finally`; no se cambió la base de Git.

Filtro reproducible:

```sh
npx vitest run --config vitest.config.mts tests/unit/orchestration/run-agent-a-turn.test.ts tests/unit/botpress/resolve-agent-a-plannerless.test.ts tests/unit/botpress/agent-a-brain-prompt.test.ts -t 'keeps Emma interpretation|keeps the same-turn structured|retains the recognized request|losing WhatsApp route|repairs call coordination'
```

Los fixtures son sintéticos. Reproducen los rechazos de formato/afirmación operacional y el agotamiento; no se atribuye al tercer intento histórico un rechazo no acreditado. Las trazas privadas originales no se copiaron al repositorio.

## Diálogo completo simulado y persistencia real

En `agent-a-call-handoff.test.ts` se incorporaron dos diálogos completos controlados: pedido con typo → interpretación `request_call` → redacción rechazada → recuperación de disponibilidad → entrega marcada en la base de prueba → respuesta posterior.

| Respuesta posterior | Resultado comprobado en PostgreSQL |
|---|---|
| «Sí, dale» | El pedido inicial reserva cero; queda `call_preference=call`, `awaiting_reply=call_or_chat`, contador de invitaciones cero. La confirmación posterior reserva una sola sesión y su replay es `duplicate`. |
| «ahora no» | La recuperación inicial no ejecuta; la negativa posterior conserva cero sesiones. |

El texto obtenido de recuperación es «Dale, puedes atender ahora?». Es el respaldo operativo existente, no una respuesta real de DeepSeek. En llamada ya solicitada devuelve «La solicitud de llamada ya está registrada.» y en `in_progress`, «La llamada figura en curso.». No promete que haya sonado.

## Verificación

| Comprobación | Resultado |
|---|---|
| Unitarias focales: 11 archivos | **843 aprobadas, 10 omitidas preexistentes** |
| Integración: handoff + continuidad directa | **80 aprobadas** (42 + 38), PostgreSQL local descartable |
| `npm run typecheck` | Aprobado |
| ESLint focal de backend y pruebas con `--max-warnings=0` | Aprobado |
| `git diff --check` | Aprobado |
| Modelo real / WhatsApp / proveedores reales | No ejecutado, fuera del alcance autorizado del worker |
| Build, lint global y suites combinadas A+B+C | A cargo del líder sobre la integración |

Comando unitario:

```sh
npx vitest run --config vitest.config.mts tests/unit/botpress/decision-provider-parity.test.ts tests/unit/orchestration/run-agent-a-turn.test.ts tests/unit/botpress/agent-a-brain-prompt.test.ts tests/unit/botpress/resolve-agent-a-plannerless.test.ts tests/unit/botpress/agent-a-brain.test.ts tests/unit/botpress/agent-a-action-feedback.test.ts tests/unit/conversation/agent-turn-policy-v2.test.ts tests/unit/conversation/call-availability-stabilization.test.ts tests/unit/messaging/whatsapp-direct-call-consent.test.ts tests/unit/calls/call-consent.test.ts tests/unit/botpress/call-handoff-fast-path.test.ts
```

Integración: `npx vitest run --config vitest.integration.config.mts tests/integration/agent-a-call-handoff.test.ts tests/integration/whatsapp-direct-call-continuation.test.ts`. Un wrapper Node leyó las credenciales locales sin imprimirlas, verificó `127.0.0.1:55432/studyx_pilot_emma_a` y configuró `TEST_DATABASE_URL` y `DATABASE_URL`. Se usó administrador únicamente de esa base descartable para fixtures; proveedores simulados. No se leyó `.env` ni se accedió a producción. No hubo migraciones concurrentes.

ESLint raíz ignora `botpress-agent`; el primer intento con esos archivos y `--max-warnings=0` falló por cuatro advertencias de archivos ignorados, sin errores de código. Se repitió explícitamente sobre los archivos backend/pruebas incluidos por la configuración, con salida limpia. Las fuentes Botpress se validan mediante tipos y pruebas. Los errores iniciales de tipos de fixtures nuevos se corrigieron con mocks tipados y parsers reales; no se cambiaron configuraciones para ocultarlos.

La cobertura existente ejecutada incluye consentimiento directo/aceptación/disponibilidad, sí ajeno a disponibilidad, llamada activa, correo escrito, número alternativo, revisión de destino, expiración, revocación durante despacho, leases, concurrencia/replay, ofertas proactivas y límite, promociones entregadas frente a pendientes/no autorizadas, y guardas de progreso de llamada. La prueba de oportunidades comerciales de segunda/tercera interacción y dudas persistentes sigue siendo responsabilidad del modelo: no se introdujeron disparadores deterministas para fabricarla.

## Límites y entrega

Sólo se modificó `mandatoryRepairDirectiveV1` dentro del módulo de instrucciones, con autorización del líder; no se cambió la voz canónica v132, módulos generados, versiones, migraciones ni referencias de publicación. El cambio técnico basta para dejar de imponer una oferta proactiva cuando se está reparando una coordinación. No prueba por sí mismo calidad conversacional: hace falta evaluación con modelo real y revisión del dueño antes de promoción.

La cola entrante corresponde al bloque C y el seguimiento posllamada al B; no se cambian aquí. La revisión arquitectónica final, integración, versiones/provenance y publicación de la única rama quedan a cargo del líder. No se hizo push ni despliegue, ni llamadas o envíos reales.

Reversión: revertir el commit del bloque A preservando datos y efectos; no borrar sesiones ni recibos. Las pruebas verifican ejecución única, pero este bloque no sustituye la evaluación final combinada ni la comprobación controlada posterior a un despliegue autorizado.


## Addendum — frontera real de transporte y consentimiento desconocido

La integración del líder detectó un caso que los primeros mocks de propuestas no cubrían: el transporte real DeepSeek simulado devuelve repetidamente `request_call`, `messages=["Con gusto te llamamos."]`, `proposed_action=none`, y el motor agota la reparación de `call_confirmation`. La reproducción con el test del líder copiado temporalmente a este worktree volvió a emitir la aclaración genérica (**1 fallida, 2 omitidas por filtro**).

Se siguió la frontera exacta: los eventos `agent_a_commercial_plan` y `agent_a_brain_generation` ya estaban presentes antes del rechazo; el generador sí entregó la propuesta. No fue necesario transportar evidencia dentro de excepciones ni cambiar el generador. La guarda agregada al respaldo exigía `contact.consent_status === allowed`, mientras la política vigente permite responder a un inbound válido con consentimiento de mensajería `unknown`. Es una condición conversacional diferente de la evidencia de disponibilidad exigida para marcar.

Corrección adicional mínima: rechazar explícitamente `revoked`, conservando `policy.may_respond`, `contact.blocked`, negativa/chat, identidad de lote y frescura. `unknown` permite únicamente la pregunta segura de coordinación; ninguna acción, permiso, disponibilidad ni destino se hereda. No se tocó el dispatcher.

La regresión nueva usa el generador real y el parser real mediante `fetch` interceptado, sin `ports.generateDeepSeek` de prueba. Con `unknown`, tres respuestas inválidas agotaban el motor y dejaban `agent_turn_v2=null` antes (**1 fallida, 19 omitidas**); después queda la coordinación con `none`, `conversation_only`, `call_offer=null` y el contador de invitaciones sin cambios. Se añadieron negativos explícitos de `revoked` y `may_respond=false`; se mantienen bloqueado, chat, cambio de lote y supersesión.

Verificación posterior: **846 unitarias aprobadas, 10 omitidas preexistentes** en los mismos 11 archivos. El caso completo del líder, contra PostgreSQL `_a` y proveedores simulados, pasó con **1 aprobada, 2 omitidas por filtro**: typo → disponibilidad sin invitación/reserva → entrega → sí inequívoco → un despacho con dos drains y ningún duplicado al reiniciar. Duración de esa corrida: 11,79 s. No representa latencia de producción ni evaluación del modelo real. La copia temporal del test del líder fue retirada sin versionarla. Tipos, lint focal y diff check se repitieron.


## Addendum — procedencia de rechazos y agotamiento (P2 arquitectónico)

El resolver emitía nuevamente `proposal_rejected` al agotar la reparación incluso si ésta había lanzado antes de devolver un candidato. Eso podía hacer parecer que había un tercer rechazo acreditado. Se agregó procedencia opcional a las observaciones, sin cambiar la ejecución ni los presupuestos:

- `proposal_rejected` con `boundary=initial`: rechazo de la propuesta inicial.
- `proposal_rejected` con `boundary=repair_candidate`: candidato realmente devuelto y rechazado, incluido `repair_of.rejection_id` incorrecto. Se emite una vez.
- `proposal_recovery_exhausted` con `boundary=recovery_exhausted`: agotamiento de recuperación, no un candidato adicional. Explicita `candidate_returned` y `repair_failed_before_candidate`; conserva la última validación estructurada como diagnóstico, con esta procedencia distinta.

Una excepción añade únicamente `error_code`: código interno `BRAIN_*` limitado, `PLANNERLESS_PROPOSAL_REJECTED` o `REPAIR_FAILED`. Nunca se agrega `error.message`, payload, contacto ni texto del proveedor. El parser puede conservar un path estructural ya saneado como antes; eso no acredita una propuesta devuelta. No se transporta intención mediante excepciones.

Reproducción: cuatro variantes nuevas fallaban en el estado anterior al cambio de observabilidad (faltaba `boundary`). La base exacta de esta continuación es `971e7130c4941f5eb79bb4756594a163291a8e66`. Las cuatro variantes son candidato inválido, excepción de transporte con datos sintéticos para probar no filtración, excepción del parser sin propuesta y `repair_of` inválido. Antes: **4 fallidas, 182 omitidas por filtro**. Después: **4 aprobadas, 182 omitidas por filtro**.

Verificación ampliada P2: **272 aprobadas en siete archivos** (resolver, motor, action feedback, journal, call correction/evidence, natural evidence regression y HTTP evidence); tipos, lint focal y `git diff --check` aprobados. Se preservaron los mismos errores de dominio y resultados; no hubo nuevas llamadas, envíos, ejecución ni pruebas contra servicios reales. No se cambió ninguna versión ni fuente canónica. No hizo falta repetir PostgreSQL para este cambio de metadata; la integración final combinada corresponde al líder.
