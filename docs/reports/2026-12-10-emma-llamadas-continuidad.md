# Emma: llamadas, continuidad y bandeja de WhatsApp

Entrega para revisión de Lucas. Rama `codex/emma-llamadas-continuidad`. Sin merge a main, despliegues, mensajes, llamadas, cobros o altas reales; sin cambios de credenciales, configuración externa ni datos de producción.

## Entrega vigente · materiales y diagnóstico de voz

Integrar la punta de `codex/emma-llamadas-continuidad`, código `cc6fd3e`, referencia de publicación `1e7b858`. Incluye dirección administrativa, brain v226 y canónico v132. Los identificadores posteriores en este informe son históricos.

1. Antes de desplegar, aplicar en orden las migraciones pendientes `20261210010001_whatsapp_inbox_lease_ownership.sql` y `20261210010002_retell_tool_requests.sql`. Verificar la ejecución de la función privada con el rol de aplicación. No requiere secretos nuevos.
2. Confirmar que `STUDYX_PUBLIC_ASSET_BASE_URL` apunta al dominio HTTPS que publica los PDF de WhatsApp. Probar `enviar_material` con `tipo=temario` y `curso=masoterapia`, luego con `tipo=testimonios`. El chat original recibe el enlace al programa o ficha oficial y una historia real en texto con su rubro. No se garantiza que haya un caso de cada especialidad.
3. Repetir la misma solicitud en una llamada controlada. Deben verse dos solicitudes con el mismo identificador de entrega y un solo envío. Revisar `retell.audit.unavailable` si el registro falla. Una falla del registro no reintenta la acción comercial.

### Consulta para soporte con acceso de lectura a la tabla privada

Usar el identificador de Retell como parámetro de texto `$1`. La última columna refleja el estado registrado del envío de WhatsApp.

```sql
SELECT r.received_at, r.completed_at, r.request_id, r.tool, r.material_type,
       r.phase, r.http_status, r.accepted, r.error_code, r.call_id,
       r.send_state, r.delivery_id, d.state AS delivery_state
FROM studyx_private.retell_tool_requests r
LEFT JOIN public.outbound_deliveries d ON d.id = r.delivery_id
WHERE r.call_id IN (SELECT id FROM public.call_sessions WHERE provider_call_id = $1)
   OR (r.call_id IS NULL AND r.reported_call_hash = encode(sha256(convert_to($1, 'UTF8')), 'hex'))
ORDER BY r.received_at;
```

La huella del identificador declarado ayuda a ubicar rechazos de validación, sin verificar identidad. Para errores anteriores a la lectura del cuerpo, buscar por horario UTC y herramienta. Una fila sin cierre puede indicar interrupción o fallo de escritura. HTTP 200 puede contener `accepted=false`. `submitted` indica aceptación del envío y la entrega se verifica en `delivery_state`. Ante `unconfirmed` o un rechazo con referencia de entrega, conciliar antes de reenviar. Los pedidos que nunca alcanzan la ruta de Sigma, por ejemplo un rechazo previo del proveedor, requieren registros externos. Esta tabla no reconstruye llamadas previas al despliegue.

## Histórico del 10/12 · brain v226 y canónico v132

Integrar la punta de la rama con código `981f12f` y referencia de publicación `cc9fa29`. Las referencias que siguen son históricas. Antes del despliegue sigue pendiente aplicar `20261210010001_whatsapp_inbox_lease_ownership.sql` si todavía no está registrada.

- Reproducimos `CALL_WORKSPACE_UNRESOLVED` al pedir una llamada en el primer turno con perfil completo y sin estado comercial previo. La reserva puede usar la ruta de WhatsApp verificada, con recibo vigente y membresía activa. Rechaza discrepancias entre fuentes. Se conserva el consentimiento y la espera de entrega previa al despacho.
- Emma distingue un pedido inmediato de uno sin horario y respeta horarios futuros. Se reforzó la invitación de apertura y ante dudas persistentes. El comportamiento comercial canónico mantiene la última palabra.
- Pasaron 6118 pruebas unitarias, con 28 omitidas y 7 pendientes, 85 de integración seleccionadas, tipos, compilación y control de Botpress. El lint habitual pasó. Al forzar el análisis del archivo excluido de Botpress quedaron tres avisos previos por variables sin uso.
- Durante el ajuste, con DeepSeek real y datos sintéticos, pasaron cinco recorridos locales con despacho simulado y dos pruebas de seguimiento. Se comprobó una sola llamada tras cada pedido inmediato o confirmación, ninguna con rechazo o preferencia por chat y precios correctos con planes de prueba válidos.
- En la revisión final, 10 de 11 escenarios de invitación pasaron sin reparación. En la duda por tiempo y precio, el validador rechazó una invitación duplicada. Tres repeticiones aisladas pasaron sin solicitar reparación. El resultado sigue siendo variable. No se observó una doble llamada.

Después del despliegue, probar con un número controlado el pedido inicial, la aceptación, el rechazo, el seguimiento por silencio y la recuperación tras buzón. Medir desde el acuse hasta el inicio en Xendra y verificar el cierre en Retell. Validar aparte la firma de ambos endpoints de Stripe, la acreditación y el alta. Esta revisión no acredita el funcionamiento en producción.

## Histórico de entrega D, E y F · 10/12 por la tarde

En esa revisión la rama contenía el pin `0883b1a` y el código `ddd3bc3` (brain v225, canónico v132). Las referencias anteriores de este informe corresponden a la revisión A–C. Sigue siendo necesaria la migración previa `20261210010001_whatsapp_inbox_lease_ownership.sql`. D–F no añaden migraciones.

- D. Sigma registró AGENT_A_FOLLOWUP_UNSUPPORTED_NARRATIVE en el intento inmediato. Se admite una reformulación dentro de los dos intentos del compositor, con validación completa y respaldo intacto. El contenido exacto rechazado en producción sigue sin conocerse.
- E. registrar_resultado permite una nota de compromiso limitada para buzon_de_voz y corto_la_llamada, con resumen y sin efectos comerciales. La nota se deduplica y cede ante análisis completos. Verificar el cuerpo real anonimizado del agente de voz. El corte de IVR sigue siendo externo.
- F. Tras entrega o lectura comprobada se reanudan en paralelo la llamada y la conciliación comercial. Se espera el resultado de ambas. Medir los tiempos después de desplegar, sin asumir una reducción de los 6,4 segundos completos.

Pasaron 6117 unitarias (27 omitidas, 7 pendientes), 163 de integración seleccionadas en PostgreSQL local inicializado y 9 HTTP con proveedores simulados, incluida la reformulación antes del respaldo sin envío duplicado. También pasaron Turbopack, tipos, lint de archivos modificados, validación del agente y 25 pruebas de publicación repetidas tras actualizar el pin. Siguen pendientes modelo real, despliegue y prueba controlada de extremo a extremo. No se tocaron Stripe, Xendra ni el agente de voz.

## Base y arquitectura

Se partió de `457624f2256074db20ce483ef10b7525e3060252`, punta de `codex/personalidad-martes`. GitHub se consultó al inicio y durante la integración: `origin/main` seguía en `46a9ea898c029066d4406b111e1a2be69f71bed5`, ancestro común y directo. No había cambios adicionales de main que mezclar. Los archivos originales no versionados del usuario se conservaron intactos.

El arquitecto aprobó el enfoque antes de implementar. Tres workers trabajaron en ramas/worktrees independientes desde el mismo SHA; sólo el líder integra y publica. Emma conserva interpretación, estrategia y redacción; el backend valida requisitos, consentimiento, estado, propiedad e integridad, y ejecuta una vez los efectos autorizados.

La fuente canónica y sus dos módulos generados permanecen idénticos a `457624f`: **v132, voz v123 del lunes 30/11 y martes 1/12 con las capacidades posteriores**. Se regeneraron para comprobar paridad, sin introducir reglas de personalidad. El brain técnico pasa a **v225** por las correcciones de recuperación. La preservación textual y las simulaciones no acreditan por sí solas calidad conversacional con un modelo real.

## Incidentes: evidencia, causas y comportamiento

| Incidente | Antes / causa comprobada | Corrección y comportamiento posterior | Límite de la conclusión |
|---|---|---|---|
| Pedido «hay alguien que me peuda llamar?» y variante correcta | Emma proponía `request_call`; reparación y respaldo perdían esa lectura y la volvían a inferir del texto. El typo no era la causa. | Interpretación estructurada válida, efímera y ligada al turno/lote/token/mensajes exactos. Se conserva durante reparación y agotamiento en ambas rutas; se pregunta sólo el requisito operativo faltante, sin acción de llamada. | No se heredan consentimiento, disponibilidad, destino ni acciones rechazadas. |
| Invitación confundida con coordinación | La reparación de `call_offer` ordenaba conservar una invitación proactiva y esperar aceptación incluso ante pedido directo. | Disponibilidad y datos de una llamada solicitada van en `messages`, con `call_offer=null`; no consumen invitaciones. La invitación proactiva mantiene su contrato, límites y preferencias. | El modelo sigue eligiendo cuándo ofrecer comercialmente; no hay nuevos disparadores por keywords. |
| «incluido lo de Excel Integral» | El guard factual lo trataba como regalo; al reparar también se perdía la intención válida de llamar. | Feedback acotado sobre la afirmación ambigua, conservando el pedido y los requisitos. La guarda de regalos permanece intacta; el contraste realmente indebido sigue bloqueado. | La frase ambigua no queda autorizada automáticamente por `request_call` ni por rol `paid`. |
| Falta de pregunta / inversión de roles con llamada activa | Borradores decían que faltaba confirmar sin preguntar o que Emma esperaba la llamada del cliente. | Contexto técnico de reparación exige seguir el siguiente requisito real; pregunta disponibilidad una vez y distingue llamada solicitada/en curso. Respaldo factual seguro incluso en `handoff`, sin otra reserva ni afirmar timbrado. | No se agrega un detector de estilo ni se inventa estado del proveedor. |
| Coordinación descartada con consentimiento `unknown` | La prueba conjunta detectó que el nuevo respaldo exigía `allowed` para una respuesta conversacional, aunque `policy.may_respond` permitía contestar. | Se bloquea revocación explícita, bloqueo y política negativa; se permite la pregunta segura con `unknown`. La ejecución conserva sus requisitos independientes. | Fue un defecto de integración detectado y corregido; no una causa atribuida al incidente original sin evidencia. |
| Tercer rechazo aparente | El resolver podía reemitir el rechazo anterior al agotarse una reparación que no devolvió candidato. | Se distinguen `initial`, `repair_candidate` y `proposal_recovery_exhausted`, con `candidate_returned`, frontera y código saneado. No se cuenta un candidato inexistente ni se registra el error libre. | Cambia la evidencia, no la autorización ni la ejecución. |
| Posllamada a +128,225 s del análisis | Cierre y análisis existieron; la vía inmediata también existía. La coincidencia con 125 s no identifica qué frontera falló. | Trazas correlacionadas de proyección, programación, entrada efectiva, candidatos/exclusión, composición, frontera física, resultado y marcador. HTTP real prueba `after()` y el intento inmediato con ambos eventos; respaldo intacto y misma clave `post-call:<call_id>`. | **Causa histórica abierta** hasta contrastar logs Sigma. La instrumentación no se presenta como arreglo del retraso observado. |
| Análisis recibido confundido con efecto verificado | `analysisReady` dependía de `result!=null`; la proyección limpia resultados comerciales sin recibos. | Análisis completado separado de resultado informado y efecto verificado. Una venta informada puede dar contexto de pago pendiente; voz, link o cita sin recibo no se convierten en hechos. | No acredita el pago Stripe del incidente ni cambia Stripe/Xendra/Retell externos. |
| Estado cambiado mientras se compone | El pago se leía antes de generar; inbound y nueva llamada tenían protección desigual en llamadas normales y recuperadas. | Relectura antes del envío y en `beforeSend`: pago, baja/DNC, nuevo inbound, otra llamada y pertenencia/ruta. Texto financiero obsoleto se omite con razón, conservando identidad y recibos. | Una entrega aceptada se concilia sin reenviar. Un borrador legado sin snapshot financiero requiere tratamiento conservador y queda observable. |
| Borradores omitidos bloquean recuperación | Con 51 borradores antiguos sin snapshot, los primeros 50 podían ocupar indefinidamente el barrido limitado. | Disposición durable `review_required` con llamada, motivo y hash del borrador, sin afirmar envío; sale del barrido ordinario. La llamada nueva progresa en la segunda pasada y no se reenvía en la tercera. Aceptación posterior y DNC conservan sus excepciones. | La revisión pendiente no se reanuda automáticamente. No se borran outbox, tokens ni reservas inciertas. |
| Captura de WhatsApp aún no ingresada | Un mensaje durable en el inbox podía abrir la ventana sin invalidar el borrador: todavía no existía en `messages`. Reproducción roja en composición y frontera física. | Se verifica también la captura, por workspace, WABA, receptor, identidad canónica y conversación. Se excluyen origen, duplicados, status e histórico demostrado. La precisión de segundos se trata como intervalo; un orden indeterminado se bloquea como `INBOUND_ORDER_AMBIGUOUS`. | No se inventan milisegundos ni se usa el teléfono aislado. Una captura posterior no borra una aceptación ya registrada. |
| Cita nueva de la misma llamada | Un acuerdo confirmado mediante herramientas reales durante composición/envío podía dejar salir el borrador anterior. | Snapshot del recibo de agenda y revalidación en ambas fronteras. La huella usa instantes epoch y revisión/estado, estable entre sesiones con distinta zona horaria. | La cita no autoriza marcar; se conserva el recordatorio y se evita el texto incompatible. |
| Aceptación anterior a una revocación | Meta aceptaba, fallaba el marcador y después `CONTACT_BLOCKED` podía impedir la conciliación y ocupar el límite. | Vía interna bajo lock, después de DNC y antes de política de nuevo contacto: concilia la aceptación exacta sin compositor ni sender, con permiso todavía revocado. Con límite 1, el siguiente caso progresa tras conciliar el antiguo. | Sin aceptación comprobada no entra en esa vía. No se reconstruye una venta ni se crean decisiones comerciales. |
| Bandeja retenida / respuesta a +154 s | `OWNER_OR_SCOPE_HELD` borraba el motivo original; los 3/27 intentos no prueban abandono o cambio de owner. | Motivos específicos, tiempos de transición y clasificación de supersesión. Consulta de reserva vigente antes de continuar y entregar; consumidor vencido no avanza, otro reutiliza la decisión comprometida una sola vez. | **Causa histórica abierta**; no se acortan leases/waits ni se liberan todos los trabajos. Un `held/superseded` legítimo es terminal y no bloquea la nueva captura. |

## Comparación de conversaciones

Simulaciones con datos sintéticos, modelo/proveedores interceptados y PostgreSQL real:

1. Datos escritos ya completos → pedido con typo → propuestas rechazadas → «Dale, puedes atender ahora?» → entrega confirmada → sí vinculado → una sola llamada simulada. El primer pedido reserva cero y consume cero invitaciones. Dos consumidores y el replay no duplican el despacho.
2. Mismo pedido → «ahora no» → cero llamadas. Un sí a otra pregunta/oferta general no sustituye la disponibilidad; se conservan los contrastes existentes.
3. Nuevo «Mejor seguimos por chat» durante la generación anterior → una respuesta al nuevo mensaje, cero llamadas y ninguna respuesta vieja. La liquidación anterior conserva `WHATSAPP_NEWER_INBOUND/superseded`.
4. Cierre de llamada y chat retomado durante composición → se omite el borrador posllamada con motivo verificable; la bandeja procesa el nuevo mensaje. Un pago confirmado en composición o en la frontera física impide enviar texto financiero anterior.

Los textos son resultados de un respaldo o propuestas simuladas, **no respuestas obtenidas de DeepSeek real**. No se afirma haber reproducido íntegramente la conversación privada del incidente ni demostrado que sonó un teléfono.

## Pruebas y entorno

PostgreSQL 17.10/pgvector local descartable. Workers con bases `_a`, `_b`, `_c` en `127.0.0.1:55432`; verificación global con cluster nuevo en `127.0.0.1:55433`, roles propios y plantilla limpia. HTTP se verifica separadamente en `127.0.0.1:55434` como `orchestrator_role`, sin interferir con pruebas globales de roles. Nunca se usó `.env.local` de producción como base de tests. Fixtures administrativas únicamente locales y comprobaciones de permisos con `SET LOCAL ROLE orchestrator_role`. Proveedores simulados y barreras/reloj controlado en las carreras.

Cada corrección tiene reproducción roja/verde. La prueba combinada expuso el guard `unknown` que los fixtures unitarios iniciales ocultaban; se corrigió y se repitió el recorrido real. Informes por bloque con comandos y límites: [A](2026-12-10-emma-block-a.md), [B](2026-12-10-emma-block-b.md), [C](2026-12-10-emma-block-c.md).

Verificación final sobre `a5a524139cfa68463079792fb8cc15f93344f17f`, con código de aplicación fijado en **`6f209db16d3ff78d3526ba688f727a7445596bf3`**. Los commits posteriores sólo contienen pin, pruebas/evidencia o documentación; el guard de release comprueba esta separación.

| Comprobación | Resultado final |
|---|---|
| `npm run test:unit -- --maxWorkers=4` | **6106 aprobadas, 0 fallidas**, 27 omitidas y 7 pendientes (`todo`); 336 archivos aprobados, 2 omitidos. |
| `npm run test:integration` con PostgreSQL nuevo en 55433 | **1488 aprobadas, 0 fallidas**, 29 omitidas; 137 archivos aprobados, 7 omitidos. Incluye los tres bloques y regresiones comerciales. |
| `post-call-http-after.test.ts`, con `POST_CALL_HTTP_DATABASE_URL` local en 55434 | **8/8 aprobadas** con Next HTTP y `after()` reales, rol de aplicación confirmado. Esas ocho aparecen omitidas en la corrida global y se ejecutan separadamente; las otras 21 omisiones son las preexistentes. |
| `emma-calls-continuity.test.ts` + `emma-process-concurrency.test.ts` | **5/5 aprobadas dentro de la corrida global**: diálogos, supersesión y chat retomado; dos procesos OS independientes para una sola llamada y un solo seguimiento, con reinicio/replay sin duplicar. |
| B ampliado: carreras, recuperación administrada y HTTP, en worktree del worker | **101/101**, además de 485 unitarias de llamadas. Sus casos de PostgreSQL se repitieron en la corrida global final; HTTP se repitió por separado en el líder. No se suman estos conteos a los anteriores. |
| Tipos raíz y Botpress: `npm run typecheck`; `npx tsc --noEmit -p botpress-agent` | Aprobados. |
| `npm run lint` y `git diff --check` | Aprobados. |
| `npm run check` en Botpress | `valid=true`, assets y tipos válidos, cero errores/advertencias de validación. La telemetría PostHog del CLI no pudo salir por la red; no invalida la comprobación local. |
| Generación/paridad del canónico | Aprobada; fuente y dos módulos v132 idénticos a la base. |
| `npm run build` / Turbopack | **Bloqueado ambientalmente**, exit 1: proceso/bind de PostCSS denegado con `EPERM`, también con escalación. Misma falla en base y fuente final. |
| `npm run build -- --webpack` | **Aprobado**, exit 0; staging verifica 114/114 materiales y genera las rutas. Resultado separado del bundler de publicación. |
| Pin/procedencia y preparación local de fuente | **25/25 pruebas focales**; `prepared=true`, `build_executed=false`, `remote_operations=0`, desde worktree limpio del pin. La preparación no autentica ni publica. |
| Modelo real / personalidad multitur­no real / entrega a teléfono | **No ejecutados**. Las simulaciones, hashes y aceptación del proveedor falso no acreditan esos resultados. |

La preparación local usa la fuente `6f209db…` y hash de instrumentación `4fac64dd9b9e167f50a6d9b84015656441f01d4d1aded48977148e677568ab76`. No se construyó ni publicó un bundle Botpress remoto. Resumen saneado y versionado: [verification-summary.json](evidence/2026-12-10-emma-continuidad/verification-summary.json). Logs completos locales en `/private/tmp/studyx-emma-continuidad-20261210/`; no se subieron trazas privadas.

En el HTTP final, cierre→aceptación y marcador observados por el test fueron **555 ms Xendra / 459 ms directo**; análisis→frontera física, **70 / 24 ms**. Separación de análisis solicitada: +393 ms. El intento ocurrió antes de liberar el respaldo; avanzarlo a t=125 s no duplicó. Son mediciones locales con compositor/proveedor simulados, no una mejora de producción ni una promesa de entrega inmediata.

En la línea base global se observaron dos fallos heredados de conteo en `course-bonus-followup`; aislada y limpia pasó 27/27. En la corrida global final también pasó 27/27 y esos dos fallos **no reaparecieron**. No se modificaron sus assertions ni se atribuye al cambio un arreglo de bonificaciones: queda registrada la sensibilidad del harness a fixtures/orden de ejecución.

## Dictamen del arquitecto

**Aprobado para publicar únicamente la rama de revisión. No apto ni autorizado para desplegar.** La auditoría final sobre el pin `a5a5241…` no dejó hallazgos materiales abiertos. Se resolvieron los hallazgos de procedencia, starvation, citas, captura sin ingesta y aceptación posterior al bloqueo; el arquitecto revisó código y evidencia, sin afirmar haber repetido personalmente las suites.

Los gates de despliegue que permanecen son evaluación multitur­no autorizada con modelo real, validación del bundler de publicación y aplicación previa de la migración de lease. También permanecen explícitos revisión manual de borradores, orden temporal ambiguo y causas históricas pendientes de Sigma. La publicación de esta rama no reemplaza una autorización de despliegue.

## Funciones preservadas

La matriz de regresión incluye catálogo y diplomas, fichas/PDF/imágenes, audios, memoria y continuidad, Sheets/leads, negociación y objeciones, promociones/bonos y máximo de tres, cambio de curso/bonificado, venta impaga flexible, checkout/planes, prueba USD 0,50, Stripe, Central, accesos y postventa. No se restauraron archivos antiguos del runtime para recuperar la voz.

Se prueban por separado oferta por silencio de 15 minutos, cita de llamada y seguimiento pactado por chat, con funciones activas/inactivas, preferencias, cancelación y límites. Una cita, silencio o resumen de voz no autoriza marcar. Se conservan correo escrito, destino normal/alternativo, opt-out, llamada activa, ventana de WhatsApp, pertenencia, leases, deduplicación y conciliación de resultados inciertos.

## Pendientes externos y riesgos

- Lucas / Sigma: logs del 10/12 **13:39:35–13:42:00 UTC**, correlacionados por llamada/evento, para localizar dónde se detuvo la vía inmediata histórica. Buscar inicio y cero candidatos, exclusión, composición, reserva, intento, aceptación y marcador, incluidos errores de programación de `after()`.
- Lucas / Sigma: logs **13:22:10–13:24:58 UTC** con capture/batch/turn/decision, owner/revisión/alcance, token/lease sin publicarlo, supersesión, commit y liquidación. Contrastar los jobs de 3/27 intentos. La nueva trazabilidad ayuda a futuros casos; no reconstruye retroactivamente lo que no se registró.
- Lucas / Stripe: evento concreto del pago de prueba, modo/cuenta/destino, respuesta HTTP de Sigma y correlación con reserva/sesión. La voz no acredita pago; no se reenviaron eventos ni se cobró para esta entrega.
- Lucas / Xendra / Retell: grabaciones, timbrado, detección de buzón, motivos de corte y tres duraciones de 327 s. El patrón no identifica por sí solo un ajuste de configuración.
- Evaluación con modelo real: no había clave segregada en `.eval/.env.local` de los checkouts consultados ni en el entorno. No se tomaron credenciales de producción para improvisar una campaña. Falta evaluación multitur­no real comparada con la referencia histórica y revisión del dueño.
- Build Turbopack: falla ambiental de bind/creación de proceso PostCSS (`EPERM`), reproducida también con escalación. El arquitecto aprobó verificar webpack por separado sin cambiar configuración. No se equipara esa alternativa a validar el bundler de publicación.
- El harness mostró sensibilidad a fixtures/orden en dos pruebas de `course-bonus-followup` de la línea base. En la corrida final no hubo fallos y el archivo pasó 27/27; no se cambiaron sus assertions para esconderlos.
- Los borradores con `post_call_followup_disposition_v1.state=review_required` conservan llamada, motivo, hash de texto y trazabilidad. Reanudarlos requiere revisión posterior; no borrar esa metadata para forzar un envío. Aceptación comprobada y DNC pueden conciliarse sin reenviar. Los tiempos del mismo segundo cuyo orden no se puede demostrar se retienen conservadoramente.

## Instrucciones para Lucas

1. Revisar [la rama en GitHub](https://github.com/lbozzolo/studyx-agente-ventas/tree/codex/emma-llamadas-continuidad), fuente de aplicación **`6f209db16d3ff78d3526ba688f727a7445596bf3`**, pin verificado **`a5a524139cfa68463079792fb8cc15f93344f17f`**. El SHA definitivo de entrega se informa junto con la confirmación del push; `git rev-parse origin/codex/emma-llamadas-continuidad` permite comprobarlo tras `git fetch origin`. No desplegar una etiqueta vieja ni el SHA del incidente.
2. Antes del backend nuevo, aplicar **`20261210010001_whatsapp_inbox_lease_ownership.sql`**. Es read-only, sin SELECT privado, pero el runtime C depende de su función. Comprobar permisos y firma con el rol de aplicación.
3. Resolver los gates pendientes y ejecutar una evaluación local/staging autorizada con modelo real y datos sintéticos. Conservar proveedores de llamadas, Meta, pagos y Central simulados durante la evaluación automática.
4. Sólo con autorización posterior de despliegue: seguir el runbook de release, Botpress v225/canónico v132 y backend del mismo código auditado, manteniendo la migración previa. Verificar SHA/hash de artefacto, versiones y 114 rutas de materiales. Esta entrega no habilita ninguna feature en producción.
5. Prueba controlada posterior, con contacto de prueba autorizado: pedido con typo/datos completos, pregunta de disponibilidad entregada, sí vinculado y una sola llamada; repetir negativa/cambio a chat sin llamada. Cronometrar por separado cola, generación, reserva, proveedor y posllamada. Confirmar cierre+análisis, intento sin depender del respaldo, recepción visible y ausencia de duplicados al ejecutar recuperación.
6. Verificar pago real exclusivamente por su recibo Stripe y estado financiero, no por informe de voz. Ensayar un chat retomado y una confirmación financiera concurrente en staging; ninguna respuesta vieja ni nueva venta de algo ya pagado.

## Reversión independiente

- **A:** revertir sus commits de interpretación/recuperación junto con la versión/procedencia correspondiente; conservar sesiones, autorizaciones y recibos. No borrar datos para provocar otro intento.
- **B:** revertir su commit de seguimiento, conservando `post-call:<call_id>`, entregas, marcadores y reservas inciertas. La metadata de snapshot añadida es compatible y puede permanecer. No eliminar el respaldo ni resetear el ledger para reenviar.
- **C:** revertir runtime y fixtures de sus commits. La función SQL read-only puede permanecer sin uso; no hace falta borrar jobs ni deshacer datos. Si se retira la función, hacerlo únicamente después de retirar todos los consumidores nuevos.
- Tras cualquier reversión, preparar y verificar nuevamente el pin de release. No promover automáticamente main ni reinterpretar un resultado incierto como permiso para repetir un efecto.
