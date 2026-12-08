**Entrega para Lucas — venta natural de Emma, 08/12/2026**

Rama `codex/studyx-natural-sales-v219`. Brain **v219**, prompt final **v129**. Código preparado para integración; **la recuperación completa de naturalidad no está acreditada**. Las ocho generaciones reales permitidas evaluaron v128 y tuvieron resultados mixtos. v129 incorpora la revisión posterior de instrucciones, sin nuevas generaciones. No desplegué, modifiqué producción, cambié credenciales, reinicié conversaciones ni ejecuté llamadas reales. La consulta del incidente fue de solo lectura.

Se leyó AGENTS.md, su historial de decisiones del propietario, la autoridad comercial, la spec de bonificación y las instrucciones de este pedido. El architect revisó enfoque, cambios y correcciones finales; se resolvió su hallazgo material sobre la carrera posllamada.

**Base y comparación**

Se verificaron los remotos antes de empezar y al terminar: `origin/main=8012532`, `origin/codex/studyx-meta-typing-5s=9e15bfc`. La rama parte de `9e15bfc`, por lo que conserva la corrección completa de tiempos y los cambios posteriores compatibles. Se reutilizó el worktree limpio `studyx-piloto-4375`; el checkout principal tenía cambios ajenos y quedó intacto. Sin rollback general.

| Referencia | Hallazgo comprobado |
|---|---|
| `624c419`, v215/v123 | Ya contenía la obligación de preguntar mientras no hubiera elección, los cuatro temas de descubrimiento y la fórmula de conectar situación, necesidad, curso y uso. También tenía reglas que pedían no preguntar por reflejo. La tensión existía antes de Meta. |
| `8012532`, v218/v127 | Conserva esas instrucciones generales. Amplía llamadas, agenda por chat y contratos operativos. Agrega `callInvitationReminder` en el input, que duplica y endurece la guía canónica. |
| v219/v129 final | Quita la pregunta obligatoria y la recapitulación rutinaria, consolida prioridades al final del canónico y deja un solo contrato de formato de invitación. Conserva iniciativa, negociación, tuteo y las oportunidades del propietario. |

El canónico vivo se generaba desde `docs/prompts/studyx-agent-a-canonical.md`; la autoridad histórica conservaba una sección de llamadas anterior. Se alinearon los pasajes afectados con las decisiones posteriores y esta orden explícita del propietario. No se reconstruyó v127 desde la autoridad vieja.

La auditoría incluyó `claim-batch`, `prepare-agent-turn-v2`, `agent-a-context`, `sales-signal`, `run-agent-a-turn` y los adaptadores directos. Meta usa `claimConfiguredBatch`, la orquestación compartida, el mismo constructor de contexto y el generador/repair existente. El modelo DeepSeek configurado en código, temperatura 0,2 y planner apagado no cambiaron por este trabajo; el diff histórico no muestra un cambio de modelo causado por Meta. Sí se agregaron datos operativos de llamadas, destino alternativo y agenda por chat. **No hay evidencia que permita atribuir la pérdida de personalidad al transporte** ni se verificó una comparación de configuraciones remotas históricas.

**Causas confirmadas y correcciones**

- Consentimiento: el normalizador comprimía letras repetidas al final de toda la frase. Reconocía `sii` y `daleee`, pero no `sii dale`. Ahora normaliza la repetición terminal de cada token al contrastar respuestas cortas completas ya admitidas. Conserva el mensaje original y su identidad como evidencia; no amplía la autorización a cualquier frase que contenga un sí.
- Revocación: en `[sí, sí pero ahora no]`, el segundo mensaje podía quedar sin clasificación y revivir la aceptación anterior. El rechazo contextual completo prevalece. Se mantienen oferta vigente, checkpoint de disponibilidad, datos completos, teléfono/destino confirmado, número alternativo de una sola llamada, consentimiento nuevo después de terminar, ausencia de llamada activa y reserva idempotente. El razonamiento del modelo no autoriza a marcar. No se agregó un camino semántico nuevo porque la normalización compartida resuelve el caso reproducido.
- Instrucciones: había contradicciones y redundancias comprobables. Su peso causal sobre la personalidad no puede medirse como una única causa; la muestra real demuestra que el modelo también puede ignorar instrucciones explícitas. No se agregaron regex comerciales, un clasificador de naturalidad ni respuestas prefabricadas.
- Posllamada: el selector ya omitía conversaciones retomadas, pero la revalidación sólo miraba no contacto. Se verifica también la reanudación al preparar y, mediante un callback interno, tras obtener el lease y justo antes del proveedor. El callback se combina con los vetos existentes; no entra por el esquema público. Una entrega ya aceptada recupera su marcador sin reenviar.

Se conservan las invitaciones de segunda/tercera respuesta con interés identificado, dudas persistentes, enfriamiento y objeciones; máximo dos, motivo nuevo para la segunda, preferencia de chat, consentimiento y seguimiento por silencio. Se retiró únicamente la instrucción comercial duplicada fuera del canónico.

**Incidente de llamada**

Para `381ea139-1831-4b01-b4c2-519d0ccae145`, la base consultada guarda `completed`, análisis completo con **`no_es_buen_momento`**, y terminal **`user_hangup`**. No guarda buzón en su único evento de análisis. Hay cuatro envíos visibles posteriores a la finalización; por eso el selector omite correctamente el WhatsApp posllamada. No hay una entrega `post-call` ni marcador de resultado para ese ID. La exclusión actual está explicada por la conversación retomada; esto no demuestra cuándo corrió cada cron anterior.

Por separado, la regresión de `buzon_de_voz` con análisis completo y terminal `user_hangup` confirma que el escenario de buzón conserva prioridad. No se cambió esa reconciliación ni se infirió que el cliente colgó a una persona. Evidencia sin texto de clientes ni datos personales: [call-lifecycle.json](evidence/2026-12-08-natural-sales-v219/call-lifecycle.json).

**Archivos por responsabilidad**

| Archivos | Cambio |
|---|---|
| `docs/authority/prompt-agente-a-studyx-v2.md`, `docs/prompts/studyx-agent-a-canonical.md` | Descubrimiento con propósito, respuesta al mensaje actual, sin recapitulación/elogio o atribuciones personales rutinarias; oportunidades de llamada y contrato único en anexo. |
| `botpress-agent/src/prompts/agent-a-brain-v1.ts`, `botpress-agent/src/lib/conversation/agent-a-brain.ts` | Brain v219; resultado posllamada sólo si sigue siendo pertinente; retirada de `callInvitationReminder` y del contrato de formato duplicado. |
| `scripts/generate-agent-a-prompt-module.mjs`, ambos `studyx-agent-a-canonical.generated.ts` | v129, hash y cantidad de líneas fijados; módulos idénticos. |
| `src/features/orchestration/domain/sales-signal.ts` | Normalización acotada y negativa contextual compartidas por contexto, preparación y consentimiento. |
| `src/features/calls/adapters/postgres-post-call-followup-store.ts`, `application/post-call-followup.ts`, `ports/post-call-followup-store.ts` | Revalidación de conversación retomada, prioridad DNC y recuperación idempotente. |
| `src/features/messaging/application/send-outbound-message.ts` | Veto interno por mensaje antes del envío físico, combinado con el veto de la fábrica. |
| `scripts/replay-natural-sales-v219.mts` | Replay sintético, endpoint limitado, máximo ocho requests, una por caso, sin planner, juez, reparación ni efectos. |
| `scripts/lib/botpress-release-provenance.mjs` y metadata de eval | Pins de brain/prompt y aplicación; no constituyen un despliegue. |
| Tests focalizados | Consentimiento en contexto/preparación/reserva, negativa en ráfaga, carrera de envío y replay, paridad y versiones. La lista de archivos y resultados está en el resumen de verificación. |

No se cambió código de Xendra o B, contrato promocional v4, catálogo, memoria vectorial, PDFs/imágenes/videos, bonificaciones, cambios de curso, negociación impaga, Stripe, verificación de pagos, Central, postventa, citas o aislamiento. Esto acredita conservación del código; las pruebas focalizadas no sustituyen una certificación exhaustiva de todos esos flujos.

**Verificación final**

| Grupo | Aprobadas | Fallidas | Omitidas |
|---|---:|---:|---:|
| Unitarias focalizadas, 24 archivos | 954 | 0 | 10 |
| Integración, 9 archivos | 201 | 0 | 0 |
| Procedencia/pins, 1 archivo | 16 | 0 | 0 |
| DeepSeek real, proveedor y parsing | 8 | 0 | 0 |

Las 10 omitidas son generaciones live antiguas; no se habilitaron. Las integraciones usaron PostgreSQL 17 nuevo y descartable en `127.0.0.1:55435`, migraciones y seed sintético, con proveedores simulados. Ninguna prueba marcó ni envió WhatsApp real. No se ejecutaron las 16 golden ni jueces externos.

Typecheck de aplicación y harness: aprobado. ESLint focalizado con cero warnings: aprobado. Al forzar lint sobre archivos Botpress normalmente excluidos aparecen seis warnings previos de variables sin uso, sin errores; no se presenta el lint global como aprobado. Paridad/hash del generador y `git diff --check`: aprobados.

Se verificaron agrupación desde el último mensaje recibido, escritura sólo al procesar, cancelación antes de responder, replay/recibos/hermanos y entrega. `9e15bfc` queda por ascendencia. La separación entre partes sigue en **1.500 ms**: no se agregó otra espera. No se cambió el webhook ni su configuración.

Los replays de integración cubren aceptación `sii dale` con fuente exacta y una única reserva, negativa `sí pero ahora no`, chat, oferta vencida, terminal y número alternativo; resultado posllamada y conversación retomada; agrupación/escritura; negociación después del link y reemplazo seguro de checkout. Las pruebas deterministas no acreditan personalidad. Resultados por archivo y hash final: [verification-summary.json](evidence/2026-12-08-natural-sales-v219/verification-summary.json).

**Ocho generaciones reales y sus límites**

Se usó la credencial de desarrollo documentada para evaluaciones aisladas, sin imprimirla ni guardarla. Dos pedidos compararon instrucciones v218/v127 y seis usaron v219/v128; ambos con los contratos actuales y contextos sintéticos compartidos. Es una comparación controlada de prompt/preámbulo/recordatorio, no una ejecución íntegra de la aplicación histórica. Una sola muestra por caso, sin reintentos. Se agotó el límite y no se hicieron pedidos posteriores.

| Escenario candidato v128 | Observación manual |
|---|---|
| Descubrimiento cuenta propia/USA | Falló: recapituló, elogió e infirió género/salida rápida. |
| Indecisión | Recomendó un curso; evitó el menú y la invitación mecánica del baseline. Terminó con una pregunta de encaje. |
| Curso elegido + consulta de precio | Dio los planes correctos, pero empujó la elección de cuota antes de una intención inequívoca de empezar. |
| Apertura `opening_reply=2` | Omitió la invitación prevista y volvió a preguntar un objetivo ya aportado. El resolver rechazó tres afirmaciones de logística sin respaldo en ese contexto sintético. |
| Duda persistente | Invitó con motivo concreto, pero duplicó la invitación y agregó afirmaciones no respaldadas sobre Stripe y género. |
| Posllamada y cambio a chat | Continuó por chat con los planes sin interrumpir con el resultado viejo. |

Fragmentos exactos de v128, sin presentarlos como respuestas finales aprobadas:

- Recomendación: «Si tu idea es trabajar por tu cuenta, yo empezaría por Publicidad en Redes Sociales: es de lo que más se pide hoy en negocios que necesitan vender por Instagram y Facebook, y te da una base directa para manejar campañas de otros negocios.»
- Fallo en descubrimiento: «Trabajar por tu cuenta y recién instalado en USA es una buena combinación para formarte en algo con salida rápida.»
- Invitación con atribución no autorizada: «Te parece si te llamo brevemente y lo vemos juntas?»
- Continuidad: «Perfecto, seguimos por aquí.»

v129 reemplaza y reubica prioridades, en vez de añadir otro recordatorio: usar los datos para elegir el siguiente paso sin recapitulación/elogio/género supuesto; descartar preguntas ya respondidas; respetar las oportunidades de llamada; una invitación completa sólo en `call_offer`. **Es un ajuste revisado, todavía sin comprobación real posterior.** Persisten riesgos de que el modelo incumpla instrucciones, agregue afirmaciones de producto sin respaldo o empuje un cierre prematuro. No se añadieron detectores comerciales para ocultar esos riesgos.

Respuestas y acciones de los ocho casos: [personality-replay-summary.json](evidence/2026-12-08-natural-sales-v219/personality-replay-summary.json). Requests y respuestas originales comprimidos, sin credenciales: [personality-replay-live.json.gz](evidence/2026-12-08-natural-sales-v219/personality-replay-live.json.gz). El resumen conserva el SHA del snapshot evaluado y el digest del JSON original. El dry-run posterior de v129 usó ocho respuestas stub y cero solicitudes externas; sólo verifica el harness.

**Pasos concretos para Lucas**

1. Traer `origin/codex/studyx-natural-sales-v219` a su rama de integración y revisar el diff desde `9e15bfc`. Integrar la rama completa, conservando los cambios compatibles de Sigma; no reemplazar archivos por v215 ni aplicar por segunda vez el commit de tiempos. El pin de aplicación está en `scripts/lib/botpress-release-provenance.mjs`.
2. Mantener configuración, credenciales, scopes y webhook actuales. Este cambio no agrega migraciones. Verificar las migraciones ya exigidas por el piloto y seguimientos según el runbook existente; no ejecutar scripts de reset, cron de producción ni llamadas para integrar esta entrega.
3. En su entorno de pruebas, verificar brain v219, prompt v129 y su hash del resumen. El runtime directo consume los módulos del repositorio. Antes de promover el comportamiento comercial, revisar con WhatsApp los casos de descubrimiento, elección ya hecha, invitación y aceptación; v129 no tiene aprobación empírica de naturalidad. No presentar la tabla determinista como sustituto de esa revisión.
4. Del lado de Lucas/Xendra/B, contrastar la afirmación externa de buzón con el evento persistido `no_es_buen_momento`. Si el proveedor detectó buzón, revisar la traducción al resultado estructurado que emite; enviar hechos consistentes y no deducir que hubo una conversación a partir de `user_hangup`. No se implementó ni se afirma necesario un cambio concreto en su agente sin esa evidencia.
5. Mantener consentimiento actual para cada nueva llamada, resultado confirmado, opción de reintentar o chat y veto de mensajes posllamada obsoletos. No prometer un reintento automático a partir del resultado. La revisión final del architect no dejó hallazgos materiales de código pendientes; queda pendiente la validación comercial de v129.
