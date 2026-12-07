# StudyX · Plan de ejecución en Codex CLI para WhatsApp directo

> Para el coordinador de Codex CLI. Ejecutá las etapas 0 a 7 por tareas con agentes. Leé la guía `superpowers:subagent-driven-development` si está instalada. La sección 8 describe operaciones posteriores de Lucas y Thiago y queda fuera de esta ejecución.

**Objetivo.** Entregar una rama compatible con Sigma que pueda atender la venta completa de Emma por Meta. Primero se valida en el 7602 con el participante autorizado terminado en 4497. El 4375 sigue en Botpress. AburridoNT conserva su configuración de retorno.

**Arquitectura.** Next.js recibe y autentica. PostgreSQL conserva el trabajo. Un ejecutor acotado del mismo repo toma cada turno, usa Emma y los servicios actuales y registra cada intento de entrega. La ruta se decide por número empresarial y entorno. La conversación comercial permanece independiente del transporte.

**Tecnología.** TypeScript, Next.js, PostgreSQL/Supabase, WhatsApp Cloud, DeepSeek, Groq y Gemini según función. Se conservan Xendra/Retell, Stripe, Central y Sheets.

**Documentos de referencia.** Leé completos `AGENTS.md`, [plan original](2026-12-05-studyx-whatsapp-sin-botpress.md), [piloto](../../runbooks/whatsapp-meta-test.md) y los documentos de autoridad allí indicados. Aplicá las decisiones posteriores del dueño en su alcance. Este documento ordena la continuación técnica. Conservá el plan original y lo que ya funciona.

## Límites de esta ejecución

- Sí a editar en una rama nueva, migraciones aditivas preparadas en Git, pruebas locales aisladas y commits locales por etapa. Sin push, publicación de bot, despliegue, cambios de webhooks, mensajería real, llamadas, cobros, altas reales, resets ni escrituras a infraestructura compartida. Dejá la rama preparada para publicar. No uses un push como prueba porque puede disparar un despliegue.
- No edites autoridad, prompt, brain, generados, personalidad, negociación, catálogo, precios, reglas de pago, contratos de voz ni límites de consentimiento. Si una dependencia impide extraer el motor sin alterar comportamiento, separá el adaptador y documentá cualquier incompatibilidad con archivo y línea. No agregues reglas comerciales al transporte.
- No desactives Botpress globalmente. No copies tokens, chats, archivos de entorno ni datos de producción. No leas secretos para incluirlos en informes. No cambies el piloto restringido para que pueda cobrar. Nunca ejecutes la suite contra el entorno comercial.
- No agregues Redis, microservicios, otro modelo o un framework de agentes. Usá los procesos y dependencias existentes. Mantener el canal anterior operativo es una condición de entrega.

## Equipo y uso de contexto

Usá los perfiles locales de `~/.codex/agents/`. Codex CLI 0.167.0 tenía `multi_agent` activo al preparar el plan. No reescribas la configuración global. Si los modelos cambiaron, conservá el rol instalado. Un solo coordinador mantiene la lista de tareas, contratos, integración y Git.

| Perfil comprobado | Modelo y esfuerzo configurados | Encargo |
|---|---|---|
| Coordinador | gpt-6.1-sol, xhigh por defecto | Decidir interfaces, resolver conflictos, integrar, verificar y entregar. Para ahorrar se puede iniciar esta sesión en high. |
| explorer | gpt-6-luna, medium | Trazar el camino activo y los usos directos de Botpress. Devolver rutas y líneas, sin editar. |
| researcher | gpt-6-luna, medium | Sólo para dudas de Meta o límites de alojamiento. Documentación primaria, versión y conclusión breve. |
| worker | gpt-6.1-sol, medium | Implementar un paquete delimitado por vez, con sus pruebas. Puede haber dos en paralelo en archivos disjuntos. |
| architect | gpt-6-astra, high | Revisar diseño antes de implementar, errores repetidos y diff final. Esperar su respuesta y resolver hallazgos materiales. Sin editar. |

- Coordinador y architect aplican `system-design` desde `~/.agents/skills/system-design/SKILL.md`. Workers de backend aplican `nodejs-backend-patterns` desde `~/.codex/skills/nodejs-backend-patterns/SKILL.md` con los patrones de Next.js del repo. El responsable de datos lee `~/.codex/skills/supabase-postgres-best-practices/SKILL.md` y sus referencias sobre SKIP LOCKED, transacciones breves, índices parciales y privilegios. Usá las rutas instaladas equivalentes si cambian. Nada de copiar un servidor Express de ejemplo.
- Enviá a cada agente su tarea, archivos permitidos, invariantes, interfaces y criterio de salida. Pedí un resumen de hasta 12 líneas con evidencia y riesgos. No dupliques exploraciones, salidas de terminal ni el historial del chat. Sin subdelegaciones. El coordinador controla `package.json`, configuración, migraciones, archivos compartidos, integración y commits. Nunca dos editores del mismo archivo.
- Orden de trabajo · 0 → 1 → (2 y 3 en paralelo) → 4 → (5A y 5B en paralelo) → 6 → 7. Cada worker devuelve su diff sin hacer commit. El coordinador revisa y agrega sólo las rutas correspondientes. Si el mismo error aparece dos veces, enviá al architect el caso mínimo y los dos intentos antes de continuar esa tarea.
- Por paquete, hacé fallar primero la comprobación nueva por el motivo esperado, aplicá el cambio mínimo, repetí el caso y corré el grupo relacionado. Si ya pasa, registrá la cobertura y evitá reimplementar. Dejá un registro breve por etapa en `docs/reports/studyx-meta-parity.md` con SHA, comandos, resultados reales y pendientes. Para retomar, leé ese registro y el diff antes de repetir tareas.

## Qué revisar con prioridad

| Riesgo | Evidencia exigida | Etapa |
|---|---|---|
| Dos proveedores atienden el mismo chat o se cruza de cuenta | Un único dueño y ningún envío al destino ajeno, incluso con cambio de ruta simultáneo | 1 y 6 |
| Un reinicio pierde una ráfaga o duplica la decisión | Dos consumidores y una caída dejan una sola decisión por turno confirmado | 2 y 4 |
| Meta aceptó el envío y se perdió el acuse | Estado incierto y conciliación posterior, sin reenvío automático | 3 |
| Se entrega la bienvenida tarde y se vuelve a matricular | Una única alta, notificación independiente y credenciales sólo por la vía aprobada | 5A |
| Cita, compra o promesa de voz atraviesan el corte | Conservan su identidad y su autorización, sin llamada por silencio ni venta repetida | 5B y 6 |

## 0 · Preparar la rama y fijar la referencia

- [ ] Ejecutá en el checkout que contiene el piloto. Revisá los cambios locales antes de modificar el árbol.

```sh
git status --short --branch
git log -4 --oneline
git fetch origin main chau-botpress
git rev-parse HEAD origin/main origin/chau-botpress
git diff --stat origin/main...HEAD
git merge-base --is-ancestor 2418134 HEAD
```

- [ ] Referencia del 06/12/2026: Sigma y main `550d92d`, remoto `chau-botpress` en `ce5fe5a`, piloto local `4df52b0` y `2418134`. Si cambió el remoto, comparar primero. No partir sólo del remoto, perdería los dos commits locales. Si no está la referencia local, buscarla en los worktrees sin sobrescribir nada. El archivo de este plan puede estar sin seguimiento.
- [ ] Con historial verificado, crear `git switch -c codex/meta-direct-studyx` desde el piloto, o retomar esa rama si ya existe y coincide. Si hay trabajo ajeno, usar checkout aislado del SHA comprobado y llevar sólo el plan. Si main avanzó, integrar en la rama de trabajo y preservar ambas evoluciones. No reescribir historia compartida. Si hay discrepancias comerciales, separarlas del cambio de canal.
- [ ] Explorer compara `botpress-agent/src/conversations/router.ts`, `botpress-agent/src/workflows/processInboundTurn.ts`, `scripts/serve-meta-test.ts`, `scripts/lib/prepare-meta-test-turn.ts` y la selección de proveedores. Inventariar ingreso, respuesta, promesas, posventa, entrega, citas y recuperación. Verificar en qué rutas se usa el ID de conversación de Botpress y cuáles envían fuera del emisor común.
- [ ] Guardar hashes de ambos módulos generados, `docs/prompts/studyx-agent-a-canonical.md` y `botpress-agent/src/prompts/agent-a-brain-v1.ts`. En la base revisada son brain v218 y prompt v126. Fijar también el modelo y opciones de ejecución. Si main legítimamente avanzó, conservar sus versiones y dejar evidencia. Distinguir código de repo de lo realmente publicado.
- [ ] Revisar dependencias de raíz y `botpress-agent`, lockfiles, aliases y empaquetado de Next. El alias simulado de `tsconfig.whatsapp-preview.json` y el stub de Vitest no sirven para producción. Crear el registro de paridad y pedir revisión inicial al architect con la decisión de alojamiento de la etapa 2. Resolver hallazgos antes del primer cambio funcional.

## 1 · Identidad, permisos y un solo dueño por número

**Responsable** · Worker de datos con integración del coordinador. Revisar `supabase/migrations/20261205010001_whatsapp_webhook_inbox.sql`, `supabase/migrations/20261205010002_whatsapp_local_preview.sql`, `src/lib/services/channel-thread-continuity.service.ts`, `src/features/messaging/adapters/postgres-channel-identity-store.ts` y `managed-outbound.ts` en ese directorio.

- [ ] Crear `tests/integration/whatsapp-route-ownership.test.ts` y ampliar `tests/integration/whatsapp-thread-continuity.test.ts`. Casos: mismo remitente en dos negocios, número empresarial ajeno, ruta inexistente, credenciales de ambos proveedores, dos reservas simultáneas y vuelta de proveedor.
- [ ] Extender los contratos existentes cuando alcancen. Si falta, crear `src/features/messaging/ports/whatsapp-route.ts` y el adaptador Postgres. Contrato mínimo propuesto:

```ts
type Scope = { workspaceId: string, wabaId: string, phoneNumberId: string }
type Route = Scope & { owner: 'botpress' | 'meta' | 'paused', revision: number }
type ResolveRoute = (scope: Scope) => Promise<Route | null>
```

- [ ] Guardar en la base del entorno una ruta vigente por combinación y revisión creciente. Vincular la integración antigua verificada al número empresarial. En modo apagado y sin alta de ruta mantener exactamente el comportamiento anterior. Para una identidad ya migrada, una ruta ausente, ambigua, pausada o un interruptor apagado bloquea el envío directo y conserva el pendiente. Nunca elegir otro proveedor por falta de token. Mantener Telegram separado.
- [ ] Identificar al cliente por identidad autorizada de Meta dentro de su alcance, separada del número empresarial y del teléfono de llamada. Conservar los IDs canónicos, el historial, la ventana real y el linaje verificado de compras. Sin unir cuentas por nombre, sufijo, teléfono suelto ni último pago. En caso ambiguo, aislar la entrada para revisión. Con BSUID verificado habilitar chat sin inventar teléfono. Si exige relajar `contacts.phone`, hacerlo de forma compatible y acotada con restricción de identidad y pruebas de Sheets, voz y checkout. Si la app no lo admite, registrar el límite y bloquear el corte de ese recorrido.
- [ ] Agregar sólo migraciones compatibles, índices de pendientes, permisos mínimos y políticas de acceso. Confirmar que la bandeja original sólo otorga INSERT al rol del orquestador. El consumidor necesita acceso acotado a su trabajo. No importar por defecto SQL de `scripts/sql/meta-test-*`. Determinar si la migración de preview fue aplicada fuera de local. Si aún es inédita en entornos compartidos, aislarla en el montaje local y actualizar sus referencias. Si fue aplicada o no hay evidencia, conservar su historial, preparar la corrección aditiva necesaria y documentar la comprobación para Lucas. Probar base limpia y actualización desde esquema previo.
- [ ] Verificar el aislamiento de Botpress actual y el canal de prueba con ambas credenciales simuladas. Commit sugerido `feat(whatsapp): scope routing and identity by business number`.

## 2 · Consumir el ingreso sin depender de una terminal

**Responsable** · Worker de ingreso. Archivos propuestos `src/features/messaging/application/drain-whatsapp-inbox.ts`, `src/features/messaging/adapters/postgres-whatsapp-inbox-jobs.ts`, ruta actual `src/app/api/webhooks/whatsapp/route.ts` y prueba nueva `tests/integration/whatsapp-inbox-recovery.test.ts`.

- [ ] Probar firma inválida, GET de verificación, payload mixto, duplicado, caída de base, dos consumidores, nueva entrada durante una generación y reinicio después de confirmar una decisión. Mantener la firma sobre los bytes originales y confirmar 200 sólo tras persistir los eventos válidos en alcance. Conservar respuestas citadas y atribución de anuncios. Los estados de Meta no inician conversaciones.
- [ ] Reusar la bandeja persistente. Implementar `drainWhatsAppInbox({limit, deadlineMs, workerId})` con presupuesto de tiempo, lotes acotados y contadores sin datos personales. Reclamar mediante transacción breve, `FOR UPDATE SKIP LOCKED` o equivalente del repo, token de reserva, vencimiento y comparación del token al finalizar. Ordenar por chat y agrupar como el flujo vigente. Evitar trabajo concurrente del mismo chat. No sostener una transacción al esperar al modelo, Meta o voz. Ante fallo transitorio programar el próximo intento con espera creciente, límite y alerta. No volver a decidir una acción confirmada.
- [ ] Preferencia para Sigma: tras el commit usar `after()` de Next para despertar al ejecutor de forma inmediata y un barrido autenticado de recuperación independiente que reclame vencidos aunque no ingresen más mensajes. Crear `src/app/api/cron/whatsapp-recovery/route.ts` si no existe un ejecutor adecuado. El coordinador verifica que `CRON_SECRET`, frecuencia, duración, concurrencia y coste sean compatibles con el proyecto antes de proponer el horario en `vercel.json`. El barrido no debe ser el camino normal de respuesta. Con el modo apagado no procesa entradas ni pendientes del piloto.
- [ ] Medir el peor turno, incluyendo agrupación, modelo, reparación y pausas. Como hipótesis de dimensionamiento, 6 turnos/minuto con 15 s por turno equivalen a 1,5 turnos en curso en promedio. Medir ráfagas, conexiones disponibles y edad de cola antes de fijar concurrencia. Si el presupuesto de Sigma es insuficiente, usar el mismo consumidor en un proceso Node supervisado del repo en lugar del disparador rápido. Entregar en ese caso script npm, comando, secretos mínimos, reinicio, cierre ordenado, comprobación de actividad y propietario del alojamiento. No operar dos bucles independientes ni depender del túnel de la notebook.
- [ ] Demostrar que una interrupción antes de iniciar el trabajo se recupera sin otro WhatsApp. Si no hay información sobre el plan de Lucas, entregar el consumidor acotado y anotar la validación pendiente sin afirmar que ya está alojado. [Duración de funciones de Vercel](https://vercel.com/docs/functions/configuring-functions/duration) y [ejecución posterior a la respuesta](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package).
- [ ] Commit sugerido `feat(whatsapp): drain durable inbound work and recover expired claims`.

## 3 · Entrega directa, adjuntos y recibos

**Responsable** · Segundo worker, sin editar ingreso, migraciones ni configuración común. Revisar `src/features/messaging/ports/message-channel.ts`, `src/features/messaging/adapters/whatsapp-cloud.channel.ts`, `src/features/messaging/adapters/meta-test-delivery.ts`, `src/features/messaging/application/send-outbound-message.ts` y `src/shared/catalog/course-programs.ts`.

- [ ] Crear `tests/integration/whatsapp-direct-delivery.test.ts` con proveedor interceptado. Forzar caída antes y después del envío, acuse temprano, `read` antes de `sent`, dos entregas en paralelo, opt-out entre burbujas y cambio de revisión. Extender las pruebas de texto existentes.
- [ ] Mantener `MessageChannel.sendText` y su resultado de aceptación. Agregar en el adaptador directo capacidades tipadas para documento, imagen y los demás formatos efectivamente usados. Reutilizar el registro de entregas. La identidad lógica del efecto y parte permanece estable al cambiar proveedor. Guardar por intento dueño, revisión, canal, destino, identificador externo y resultado. Antes de cada envío verificar propiedad, ventana, permiso, contenido autorizado y que el turno siga vigente. Cercar el cambio de ruta mientras haya envíos en vuelo.
- [ ] Distinguir reservado, enviando, aceptado, entregado, leído, rechazo confirmado e incierto. Reusar estados equivalentes existentes. Si se perdió la respuesta luego de un posible envío, no reenviar automáticamente por ningún canal. Conciliar por alcance y `wamid` o correlación verificable, conservando recibos que todavía no tienen envío asociado. No adivinar por texto o proximidad horaria. Nunca degradar leído a enviado. Reintentar sólo rechazos confirmados recuperables, con espera y límite.
- [ ] Preservar el indicador de escritura sin bloquear la respuesta. En el piloto medir que se solicita al comenzar y antes de 25 s si sigue procesando. Mantener 1,5 s entre burbujas ordinarias. Para un programa solicitado o aceptado, entregar PDF → imagen → texto según lo acordado, sin links crudos ni repetir adjuntos ya entregados por un reintento. Respetar el reenvío solicitado explícitamente. Si la fuente vigente difiere en orden, documentar la diferencia en el adaptador sin editar el prompt.
- [ ] Implementar descarga de medios de Meta por identidad verificada, límites de tamaño, tiempo y tipo de archivo. Reusar transcripción actual y Gemini para imágenes. No registrar medios, URLs privadas o tokens. Si existen videos habilitados conservar sus permisos. No introducir ofertas nuevas. Commit sugerido `feat(whatsapp): deliver authorized parts and reconcile Meta receipts`.

## 4 · Una sola Emma y las mismas herramientas

**Responsable** · Coordinador con un worker para el motor. Crear o reutilizar `src/features/orchestration/application/run-agent-a-turn.ts` y `tests/integration/whatsapp-direct-turn.test.ts`. Referencias: `src/lib/services/ingestion.service.ts`, `src/features/orchestration/application/claim-batch.ts`, `src/lib/services/decision.service.ts`, `botpress-agent/src/lib/conversation/resolve-agent-a-plannerless.ts`.

- [ ] Construir un caso local con el mismo contexto y la misma propuesta grabada por ambos caminos. Comparar curso, plan, permisos, acciones, mensajes autorizados y pendientes. El replay verifica el cableado. Reservar la validación de calidad de redacción para el modelo real en pruebas.
- [ ] Implementar un único camino de orquestación portable. Entrada: reserva válida, contexto de negocio y proveedor autorizado. Salida: referencia a la decisión persistida y partes autorizadas, o el motivo real de supresión, sustitución o recuperación. Usar los tipos existentes. Reutilizar ingesta, lote, memoria, datos corregidos, herramientas, modelo, reparación, confirmación, llamadas, entrega, proyección y evidencia. Evitar HTTP contra sí mismo si ya existe el servicio interno. Mantener los contratos firmados y la interfaz antigua mientras tenga consumidores.
- [ ] Revisar dependencias transitivas de `@botpress/runtime`. Extraer funciones puras o inyectar puertos pequeños. El build del backend tiene que ejecutar el turno sin runtime, alias simulado ni credenciales de Botpress para Meta. Preservar la procedencia del artefacto de Botpress. No editar el cerebro para resolver un error de empaquetado.
- [ ] Conservar `textOnlyContext`, `conversation_only` y las prohibiciones del script del piloto en su ámbito. El entorno de paridad usa el motor real con catálogo de prueba y adaptadores aislados. Ninguna restricción exclusiva del piloto sale al camino comercial. No fabricar `source: botpress`, IDs de Botpress o recibos de entrega.
- [ ] Verificar pregunta con datos faltantes, corrección de correo, cambio de curso, promoción vigente, solicitud explícita de material, elección de plan, llamada al número alternativo y mensaje nuevo que invalida un borrador. Tras reinicio, una decisión confirmada conserva su efecto aunque falte entregar la respuesta. Commit sugerido `refactor(agent-a): run the existing sales turn through a portable channel boundary`.

## 5A · Enlace, pago, alta y bienvenida

**Responsable** · Worker de posventa. Acotar cambios a `src/features/fulfillment/post-sale/service.ts`, su consumidor directo y pruebas. Revisar `src/features/fulfillment/post-sale/access-template.ts`, `botpress-agent/src/workflows/processPostSale.ts` y la rama de diagnóstico de `src/app/api/cron/central-carga-enrollment/route.ts`.

- [ ] Ampliar `tests/integration/post-sale.test.ts` con venta sin ID de Botpress, un curso pago y bonificado, evento Stripe repetido, alta parcial, cuenta nueva y existente, y fallo de entrega después del alta.
- [ ] Mantener selección y reserva del link, precio, ambiente, referencia de pago y paquete. El link lo resuelve el backend. Usar un doble local para Stripe y Central durante esta ejecución. No cambiar endpoints, secretos, proceso financiero ni disparar la verificación de USD 0,50.
- [ ] Sustituir en ruta Meta el filtro obligatorio por `botpress_conversation_id` y el evento `studyxPostSale` por un consumidor equivalente de la notificación persistida. Conservar reserva, vencimiento, liberación y destino del mismo alumno. La bienvenida usa la plantilla determinista de acceso aprobada y sólo cursos verificados. El agradecimiento posterior conserva la intervención de Emma. Nunca pasar claves al modelo, logs ni evidencia.
- [ ] Probar que la caída de WhatsApp deja sólo la notificación pendiente, sin volver a crear pago, matrícula ni bonos. Repetir con Botpress seleccionado para comprobar compatibilidad. Commit sugerido `feat(post-sale): deliver verified access through the owning channel`.

## 5B · Voz, citas y seguimientos

**Responsable** · Worker de avisos. Revisar `src/features/calls/adapters/postgres-retell-orchestration-store.ts`, `src/features/calls/adapters/postgres-call-appointments.ts`, `src/app/api/cron/call-appointments/route.ts`, `src/app/retell/eventos/route.ts`, `src/features/conversation/adapters/postgres-chat-followups.ts`, `src/features/promotions/application/commercial-followup-service.ts` y `botpress-agent/src/triggers/commercialFollowup.ts`.

- [ ] Crear `tests/integration/whatsapp-direct-followups.test.ts`. Casos: modo Meta sin credenciales de Botpress, solicitud de material o link desde B, resumen prometido y no prometido, silencio, preferencia por chat, cancelación, opt-out, ventana vencida y trabajo programado antes de una migración.
- [ ] Reemplazar la exigencia global de configuración de Botpress en citas por disponibilidad del canal dueño. Mantener Xendra y las nueve herramientas de voz. Llamada por línea, con destino alternativo sólo de esa llamada. Mantener identificación, datos, consentimiento y deduplicación. El resumen del pack exige `enviar_resumen_whatsapp=true` para esa llamada y sólo afirma cursos realmente acordados y registrados.
- [ ] A la hora pactada se envía un único aviso por revisión y chat. Una cita de voz exige confirmación actual antes de llamar. En silencio o si elige chat no se llama. El seguimiento de chat se redacta con Emma dentro de la ventana desde el último ingreso del cliente, sin plantilla ni llamada. Para citas de voz fuera de ventana, sólo la plantilla aprobada del emisor si ya está autorizada. No introducir recordatorios nuevos.
- [ ] Dar un dueño al disparo `studyxCommercialFollowup` y a su recuperación. Verificar fuentes actuales de programación. La ruta `/api/cron/course-bonus-followups` existe sin horario en `vercel.json`. Evitar dos disparadores para el mismo acuerdo. Bloquear eventos tardíos de Botpress cuando perdieron la propiedad. Registrar cómo reasignar sólo trabajos demostrablemente no enviados.
- [ ] Probar que el aviso posllamada y el recordatorio son efectos distintos y que una repetición del evento no los duplica. Commit sugerido `feat(whatsapp): route voice commitments and scheduled followups by owner`.

## 6 · Integración y verificación económica

**Responsable** · Coordinador. Un explorer independiente puede revisar usos residuales de Botpress, sin replicar las pruebas.

- [ ] En un entorno limpio sin variables de producción, verificar el destino de `TEST_DATABASE_URL` con `tests/helpers/db.ts` y `tests/setup/integration.ts`. Sólo PostgreSQL descartable local permitido por el repo. El puerto 55583 del piloto no está entre los admitidos por la suite general. Mantener las bases separadas. No flexibilizar el verificador. Si se omiten las pruebas de integración, marcarlas como pendientes. Para el build usar sólo configuración local aislada y no heredar el pool de producción de un archivo local.
- [ ] Correr sólo el archivo pertinente en cada etapa. Al integrar ejecutar una vez los controles siguientes con dependencias de ambos paquetes. Si se mueve una prueba, resolver el nombre actual. Comprobar que se ejecutaron las pruebas y que los proveedores externos están interceptados.

```sh
npm run typecheck
npm run lint
npm run test:unit -- tests/unit/messaging tests/unit/calls tests/unit/scripts/botpress-release-provenance.test.ts
npm run test:integration -- tests/integration/whatsapp- tests/integration/meta-test- tests/integration/post-sale.test.ts tests/integration/post-call-followup.test.ts tests/integration/stripe-webhook.test.ts tests/integration/central-carga-enrollment-worker.test.ts tests/integration/direct-course-bonus- tests/integration/course-bonus-
npm run build
git diff --check
```

- [ ] Para certificar cobertura general, completar las suites del repo `npm run test:unit` y `npm run test:integration` una vez, evitando repetir la selección anterior cuando se ejecutan las completas sobre el mismo SHA. Incluir las verificaciones de “No romper” de `AGENTS.md` y el build del consumidor real. Comparar los hashes de referencia y verificar que no entran dependencias simuladas al artefacto.
- [ ] Ensayar localmente dos consumidores, webhook repetido, interrupción con envío incierto, pago repetido y cambio de propietario con cita y matrícula pendientes. Comprobar que el modo apagado conserva la ruta original y que la opción directa funciona sin conexión Botpress. Simular en ambos sentidos el retorno con recibos viejos. Registrar tiempos de captura, primer indicador, respuesta, entrega, antigüedad de pendientes y fallos. Un HTTP 200 de Meta prueba aceptación, no entrega al teléfono.
- [ ] No ejecutar rondas masivas ni gastar créditos en esta ejecución. Antes de la aceptación comercial se requieren las golden de DeepSeek real en staging que pide el repo, una vez sobre el candidato congelado con presupuesto autorizado. Si faltan, indicar PENDIENTE. No usar respuestas escritas a mano como evidencia de naturalidad.

## 7 · Entrega local para Lucas y pausa operativa

- [ ] Crear `docs/runbooks/studyx-meta-sigma.md` con orden de migraciones, verificación sin exponer valores, URL propuesta, destino de cada credencial, ejecutor elegido, arranque, recuperación, salud y reversión. Incluir el procedimiento de publicación posterior y la diferencia exacta contra main. No incluir IDs privados de personas, capturas del chat ni valores reales.
- [ ] Documentar grupos. Meta receptor usa `WHATSAPP_CLOUD_APP_SECRET`, `WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN`, `WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID`, `WHATSAPP_CLOUD_PHONE_NUMBER_ID`, `BUSINESS_WORKSPACE_SLUG`. Envío usa `WHATSAPP_CLOUD_ACCESS_TOKEN`, `WHATSAPP_CLOUD_GRAPH_API_VERSION` y el número autorizado. Registrar `STUDYX_WHATSAPP_CAPTURE_ENABLED` y el nuevo `STUDYX_WHATSAPP_DIRECT_ENABLED` con valor predeterminado false y una ruta explícita por número. El receptor de prueba y el comercial no comparten secretos por suposición.
- [ ] Verificar por presencia y función, sin imprimir valores, las variables de modelo, archivos y base del entorno autorizado. Enumerar qué queda en Botpress durante la convivencia. Conservar `BOTPRESS_MANAGED_EGRESS_*`, claves internas para clientes firmados y servicios de Lucas. No reemplazar Stripe, Central, voz, Sheets ni los permisos de alta para habilitar la prueba.
- [ ] Pedir al architect revisión del diff frente a la base, archivos sin seguimiento, migraciones, evidencias y reversión. Resolver hallazgos materiales y repetir sólo los controles afectados. Commit final de documentación, `git diff --check origin/main...HEAD`, `git status -sb` y `git log --oneline origin/main..HEAD`. Verificar que no entraron secretos ni archivos ajenos.
- [ ] Entregar SHA, rama, hashes, pruebas, tiempos, pendientes y texto breve para Lucas. Usar tabla “recorrido | estado | evidencia | riesgo o próximo paso”. Distinguir APROBADO, FALLIDO, PENDIENTE y NO APLICA. Dar estados separados de código local, publicación remota, Sigma desplegado, consumidor recuperable, prueba real del 7602 y corte del 4375. No marcar producción aprobada por una simulación. Terminar la ejecución de CLI aquí.

## 8 · Operación posterior con autorización expresa, fuera de la ejecución de CLI

1. **Thiago** publica la rama revisada y comparte el SHA. **Lucas** revisa e integra esa rama, aplica las migraciones previamente validadas y despliega inicialmente deshabilitado. Comprueba el SHA efectivo de Sigma, la salud de la base, el ejecutor y el mecanismo de recuperación. Si el merge crea un SHA distinto verifica la inclusión del candidato y el contenido final.
2. **Lucas y administrador de Meta** preparan un despliegue de prueba aislado con base propia, catálogo de prueba y sólo el 7602 y el destinatario autorizado. La ruta es `/api/webhooks/whatsapp` en el dominio de ese entorno. Confirmar alcance de la aplicación, WABA y suscripción a mensajes antes de modificar nada. Si afecta al 4375, usar aislamiento de prueba y no cambiar el destino compartido. Pausar el proceso local que pudiera competir por el 7602 y conservar la configuración de retorno a AburridoNT.
3. **Thiago** prueba tres recorridos acotados. Primero, texto con memoria, audio, temario y reenvío. Segundo, aceptación de llamada por línea, resumen prometido y seguimiento sin confirmación. Tercero, curso pago más bonificado, enlace Stripe de prueba, acreditación, alta en Central de prueba y bienvenida completa. Confirmar el destino de los eventos de prueba y sus secretos antes de pagar. Si Central o Xendra carecen de entorno aislado, dejar pendiente el efecto real y documentar qué se simuló. No cobrar dinero ni matricular alumnos reales.
4. **Sólo tras aceptación y orden de corte del 4375**, inventariar pendientes y guardar la ruta anterior. Pausar nuevas reservas de salida para el número, resolver envíos en vuelo e inciertos, garantizar captura o declarar el intervalo de interrupción, cambiar suscripción y propiedad con nueva revisión, habilitar un solo emisor y probar un chat controlado con historial. URL comercial prevista: `https://studyx-agente-ventas-sigma.vercel.app/api/webhooks/whatsapp`. Conservar los webhooks de Stripe.
5. **Retorno** si se cruza una identidad, aparecen duplicados, se pierde la entrada o falla un recorrido crítico: pausar la salida directa, conservar las entradas y recibos, conciliar lo incierto, restaurar el responsable y suscripción anteriores con revisión nueva y reanudar sólo los pendientes seguros. Confirmar un mensaje único antes de retirar la pausa. No borrar tablas, historiales ni credenciales. Al terminar la prueba del 7602, restaurar su uso anterior cuando Thiago lo indique.

**Valoración de diseño al redactar el plan: 8/10.** La falta de evidencia sobre el presupuesto efectivo de ejecución en Sigma y el cambio reversible de suscripción real impide puntuarlo más alto. Para cerrar ambos puntos, medir el turno más largo con recuperación tras interrupción y verificar con el administrador la separación de aplicaciones y el retorno de cada número. Es una valoración de diseño, no un porcentaje de implementación.
