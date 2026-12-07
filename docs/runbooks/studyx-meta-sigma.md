# StudyX Meta directo — entrega local para Sigma

Estado: código local congelado `319414b8ba77cb629a5224615a25356bbff8feda` con verificación local registrada; **no publicado ni desplegado**. Este runbook prepara la operación posterior de Lucas y Thiago, que exige autorización expresa. El número comercial sigue con Botpress y la configuración de retorno del piloto se conserva.

## Referencia y activación

Rama `codex/meta-direct-studyx`, basada en el piloto `2418134` y main `550d92d`. Ver `docs/reports/studyx-meta-parity.md` para SHAs, hashes y resultados finales. Brain v218 y prompt v126 se conservan. No se transfieren chats, datos comerciales ni archivos de entorno a otra base.

`STUDYX_WHATSAPP_CAPTURE_ENABLED=false` y `STUDYX_WHATSAPP_DIRECT_ENABLED=false` por defecto. Las credenciales no eligen proveedor: cada número necesita una ruta explícita PostgreSQL por workspace, WABA y phone_number_id. Propietario `botpress`, `meta` o `paused`; revisión creciente. No usar la ausencia de token como permiso para cambiar de canal. Telegram mantiene su camino.

URL comercial propuesta para la operación posterior: `https://studyx-agente-ventas-sigma.vercel.app/api/webhooks/whatsapp`. La primera prueba se realiza en un despliegue aislado, con su propia base y catálogo, número de prueba y participante autorizado. No modificar la suscripción compartida con el número comercial para habilitar esa prueba. Las URLs y secretos de Stripe se conservan.

## Migraciones

Aplicar mediante el procedimiento habitual de Lucas, antes de habilitar la ruta, en este orden:

1. Historial existente hasta `20261205010002` incluido. La migración de preview se conserva: no existe evidencia autorizada sobre su aplicación en entornos compartidos. Sus permisos locales no se convierten por suposición en permisos comerciales.
2. `20261206010001_whatsapp_route_ownership.sql`: rutas, historia, identidad acotada y privilegios mínimos.
3. `20261206010002_whatsapp_inbox_jobs.sql`: vínculo del lote directo, reserva/reintento del ingreso y cerco de identidad del ingreso legado.
4. `20261206010003_whatsapp_direct_delivery.sql`: intentos de entrega, identidad lógica y evidencia de recibos.
5. `20261206010004_whatsapp_send_intents.sql`: reserva atómica de intención y propiedad antes del HTTP.
6. `20261206010005_whatsapp_ingress_fence.sql`: contador independiente de ingreso para invalidar snapshots SERIALIZABLE anteriores a una captura.
7. `20261206010006_whatsapp_post_sale_owner.sql`: propietario/revisión del claim y narrativa validada recuperable.
8. `20261206010007_whatsapp_followup_owner.sql`: snapshot de propietario de citas, posllamada y seguimientos; narrativa comercial estable en reintentos confirmados.

No copiar `scripts/sql/meta-test-*` a producción. Las migraciones se verifican en PostgreSQL local descartable, tanto desde el esquema previo como desde una base limpia. No conceder UPDATE de rutas al rol de aplicación. La creación/cambio de dueño y el vínculo legado verificado son mantenimiento administrativo explícito.

Un teléfono global, nombre, sufijo o último pago no constituyen continuidad. El vínculo del hilo anterior requiere pruebas del workspace, integración, número y teléfono entrante verificado del proveedor. Bootstrap BSUID sin teléfono: **bloqueado** mientras `contacts.phone` siga siendo obligatorio/globalmente único; no cortar ese recorrido ni inventar un teléfono.

## Configuración por función

| Función | Variables / destino |
|---|---|
| Receptor Meta | `WHATSAPP_CLOUD_APP_SECRET`, `WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN`, `WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID`, `WHATSAPP_CLOUD_PHONE_NUMBER_ID`, `BUSINESS_WORKSPACE_SLUG`, `STUDYX_WHATSAPP_CAPTURE_ENABLED` en el receptor del entorno correspondiente |
| Emisor y consumidor directo | `WHATSAPP_CLOUD_ACCESS_TOKEN`, `WHATSAPP_CLOUD_GRAPH_API_VERSION`, mismo número autorizado, `STUDYX_WHATSAPP_DIRECT_ENABLED`; base y workspace del mismo entorno |
| Emma | `DEEPSEEK_API_KEY`, modelo versionado `deepseek-v4-flash`, `AGENT_A_ADVISOR_NAME=Emma`, `AGENT_A_BRAIN_V1_ENABLED=true`, `AGENT_A_BRAIN_V1_SHADOW=false`, `AGENT_A_PLANNERLESS_V2=true`; planificación comercial apagada |
| Audio e imagen | `GROQ_API_KEY`/`GEMINI_API_KEY` en el consumidor. `AUDIO_TRANSCRIPTION_PRIMARY_PROVIDER` y `AUDIO_TRANSCRIPTION_FALLBACK_PROVIDER` explícitos; por defecto deshabilitados. `GROQ_TRANSCRIPTION_MODEL`/`GEMINI_TRANSCRIPTION_MODEL` según la cadena vigente. Imágenes reutilizan Gemini existente |
| Material | `STUDYX_PUBLIC_ASSET_BASE_URL`; staging de PDF/imagen/ficha con SHA256 verificado por el prebuild existente |
| Recuperación | `CRON_SECRET` en receptor y ejecutor del barrido autorizado; `DATABASE_URL` del entorno; pool acotado con `DB_POOL_MAX` |
| Convivencia | Conservar `BOTPRESS_MANAGED_EGRESS_*`, `ORCHESTRATOR_API_KEY`, `ORCHESTRATOR_KEY_ID`, `STUDYX_SIGNING_SECRET`, servicios y permisos de Lucas |
| Operación existente | Conservar Stripe, webhook financiero, `PAYMENT_LINK_*`, `CENTRAL_CARGA_*`, Sheets y Xendra/Retell. Alta de prueba sólo con sus permisos aislados existentes |

Validar presencia y función sin imprimir valores. No asumir que receptor de prueba y comercial comparten secretos. No trasladar contraseñas de Central al modelo, claim, logs o evidencia; sólo la plantilla determinista aprobada puede entregarlas al alumno verificado.

## Ejecución, salud y recuperación

Next autentica la firma sobre bytes originales y confirma captura durable antes de responder. `after()` despierta el consumidor acotado. No es una cola durable: PostgreSQL conserva el trabajo. El barrido autenticado `/api/cron/whatsapp-recovery` recupera pendientes y leases vencidas aunque no llegue otro mensaje.

No se agregó un horario automático: plan/capacidad, frecuencia, concurrencia, presupuesto y responsable del scheduler de Sigma están **PENDIENTES**. Lucas debe provisionar/verificar ese barrido independiente antes de considerar recuperable el despliegue. Si el presupuesto real no alcanza, operar el mismo consumidor en un proceso supervisado del repo con propietario de alojamiento explícito; nunca dos bucles independientes ni el túnel de una notebook como dependencia comercial.

Comprobar captura reciente, edad de cola, jobs pendientes/leased/held/dead, vencimientos, decisiones confirmadas y entrega pendiente. Un reinicio recupera la decisión confirmada y sus partes; no vuelve a generar o ejecutar sus efectos. Estados y mensajes usan carriles independientes para que una entrega incierta no bloquee su recibo. Revisar contadores de outcome y duración sin tags personales. HTTP200/wamid es aceptación; sólo el recibo verificado prueba entrega o lectura.

Las partes se entregan PDF → imagen → texto; 1,5s entre burbujas ordinarias. El typing se solicita al comenzar y se refresca cada20s sin bloquear. Cada envío revalida dueño/revisión, identidad, ventana del mismo negocio/chat, consentimiento, contenido y vigencia. Un resultado incierto se conserva para conciliación; nunca se reenvía automáticamente por otro proveedor ni se correlaciona por texto/proximidad.

## Publicación posterior y reversión

1. Thiago publica únicamente la rama revisada después de autorizarlo. Lucas revisa/integra y verifica contenido si cambia el SHA por merge.
2. Aplicar migraciones validadas, desplegar inicialmente deshabilitado y verificar SHA efectivo, salud de base y mecanismo de recuperación.
3. Administrador Meta verifica aplicación, WABA, número, suscripción y separación de entornos. No cambiar el destino compartido del número comercial para probar el piloto.
4. Ejecutar recorridos acotados con proveedores de prueba: texto/memoria/audio/material; llamada consentida/resumen/seguimiento; pago+bonificados+alta/bienvenida. Si Central o voz carecen de entorno aislado, mantener el efecto real pendiente. No cobrar ni matricular alumnos reales.
5. Golden DeepSeek real en staging sobre el candidato congelado y presupuesto autorizado es requisito separado de aceptación comercial.
6. Sólo con aceptación y orden expresa de corte: inventariar trabajos, pausar reservas nuevas, resolver envíos en vuelo/inciertos, garantizar captura o declarar intervalo de interrupción y cambiar propiedad con revisión nueva. Habilitar un único emisor.

Para volver: pausar salida directa y conservar entradas/recibos; conciliar lo incierto, restaurar propietario y suscripción anteriores con revisión nueva, reanudar sólo pendientes probadamente no enviados y confirmar un mensaje único. No borrar tablas, historiales, pagos, matrículas ni credenciales. Conservar Botpress para canales no migrados, eventos/recuperación legacy y retorno hasta aceptación final.

## Avisos y presupuesto del ejecutor

El ejecutor elegido para el código es Node/Next, con PostgreSQL como cola durable. El drain tiene presupuesto45s (tope50s), límite8 trabajos por barrido y lease120s; la ruta declara60s. Un lease vencido puede reclamarse con token nuevo. La generación deja margen para persistir y enviar; un envío diferido reanuda las partes confirmadas. Estos límites no sustituyen la validación de capacidad/costo del alojamiento real.

El scheduler posterior debe cubrir **ambas** rutas sin horario agregado por esta entrega: `/api/cron/whatsapp-recovery` y `/api/cron/course-bonus-followups`, con Bearer de `CRON_SECRET` y observación de su resultado. La segunda consulta filas durables vencidas y ejecuta Meta directamente; no requiere un evento Botpress ni mantiene un temporizador abierto hasta el vencimiento. Verificar además los horarios existentes de `/api/cron/call-appointments`, `/api/cron/post-call-followup`, `/api/cron/central-carga-enrollment` y `/api/cron/flush-projections`. No duplicarlos. La misma base/propiedad gobierna cada consumidor. Hasta provisionar y probar estos barridos, **consumidor recuperable alojado=PENDIENTE**.

Postventa sigue separada del alta: primero se verifica pago/Central y se registra la notificación; luego el consumidor dueño entrega. Rechazo confirmado puede reintentarse dentro del plazo persistido y del máximo del sender, conservando la narrativa. Timeout o aceptación sin recibo conserva incertidumbre y no dispara nueva alta ni reenvío. Credenciales sólo en la plantilla determinista aprobada. Claims Botpress de números registrados requieren nonce vigente; un evento anterior a un cambio de dueño no revive al volver.

Citas conservan confirmación actual antes de llamar. Para el único template de cita aprobado se requieren `STUDYX_CALL_APPOINTMENTS_ENABLED`, `STUDYX_CALL_APPOINTMENT_TEMPLATE_NAME`, `STUDYX_CALL_APPOINTMENT_TEMPLATE_LANGUAGE` y `STUDYX_CALL_APPOINTMENT_BOT_PHONE_NUMBER_ID`, contrastados con el emisor. No se habilitan otras plantillas. Resumen de voz exige consentimiento de esa llamada. El destino alternativo de voz no sustituye el chat canónico de WhatsApp.

Trabajos creados con otro propietario no se reasignan automáticamente. El operador debe bloquear trabajo y ruta, verificar que no haya lease/evento/providerID, entrega iniciada, intención incierta ni intento async incierto, y sólo entonces actualizar el snapshot con `studyx_private.followup_route_snapshot(conversation_id)` en una transacción auditada. Conservar clave lógica, historial y entregas. Si no puede probarse que nunca empezó el pedido, conciliar; no reenviar.

## Comprobación de configuración y observabilidad

No se leyeron variables de despliegues ni archivos `.env.local` en esta ejecución. La comprobación de presencia efectiva en Sigma queda PENDIENTE y debe producir sólo nombres+presente/ausente+función; nunca valores ni credenciales. Una clave sintética de los tests no acredita configuración remota. Antes de arrancar verificar también la identidad de la base y workspace, flags del brain y planificador, material público generado, transcripción y permisos de Stripe/Central/voz/proyecciones.

Botpress sigue alojando los canales/rutas no migrados, ingress y workflow de sus conversaciones, disparos legacy, herramientas firmadas y retorno. Los clientes internos siguen usando las claves de orquestación y firma vigentes. No retirar sus credenciales durante la convivencia. Las dependencias de esquema compartidas son Zui2.4.1 real; el build de Next usa `tsconfig.whatsapp-direct.json` y no el stub de tests.

Métricas acotadas: `whatsapp.webhook.handler_ms`/`invocations`, `whatsapp.recovery.handler_ms`/`invocations`, `whatsapp.inbox.drain_ms`/`completed`. Tags sólo operation/mode/result; no teléfono, texto, ID de cliente ni URL privada. `metric()` es no-op fuera de Vercel; la disponibilidad/costo de Observability debe validarse antes de activarlo. Consultar también jobs por estado y edad, intentos/next retry y discrepancias entre aceptación y recibo. No inferir entrega al teléfono desde HTTP200.

Build local: Next se verificará con `npm run build -- --webpack` porque Turbopack del entorno falla al crear el proceso/puerto de PostCSS. No se modificó el bundler del proyecto. El ADK usa sus interfaces públicas generadas y versionadas (typing-indicator0.0.3, llm9.0.0, listable0.0.2), sin copiar secretos/dependencias de entornos. Antes de una publicación posterior se recomienda actualizar la CLI Vercel65.3.1 con `npm i -g vercel@latest`; esta ejecución no la actualizó ni publicó.

## Corte de revisión para Lucas

El inventario exacto del candidato frente a main está en `docs/reports/studyx-meta-main-diff.txt`; el informe distingue base piloto, código congelado, instrumentación y artefacto. Revisar también el parche completo de `git diff origin/main...HEAD`. Los commits posteriores al código congelado sólo preparan herramientas de procedencia y evidencia local. La preparación no autoriza push, deploy, cambio de suscripciones ni migraciones compartidas.

Resultado:unitarios completos5865/0,17 proyecciones adicionales aprobadas;NextWebpack yADK aprobados. Integración completa conserva ocho fallos de la referencia original;las extensiones locales estaban completas antes de la corrida final. Preview20/20 en base separada. Aceptación comercial y No-romper general:PENDIENTES. Ver la tabla y los nombres exactos en el informe/JSON antes de integrar. Esta evidencia no autoriza un corte ni un deploy.

Para reproducir localmente, provisionar PostgreSQL17 con pgvector en `extensions`,pgcrypto y search_path `public,extensions`;usar sólo los puertos permitidos por `tests/helpers/db.ts`,base limpia para la suite y otra llamada `studyx_whatsapp_preview` para esos20 casos. Ejecutar bajo `env -i`,sin archivos de entorno,y preload de red local. El JSON conserva comandos,resultados y hashes de logs bajo `/private/tmp/studyx-meta-parity/`. No usar el pool ni el proceso del piloto existente.


## Nota operativa 2026-12-07

Este documento conserva la evidencia histórica del candidato anterior. Para preparar el 4375 rige además [studyx-piloto-4375.md](studyx-piloto-4375.md), con selector exacto, cuarentena durable y retorno. Recovery por minuto y espera de lotes ya fueron corregidos por Lucas en la base 4e5a92f; no reimplementarlos. No activar el cron global de bonificaciones ni seguir las indicaciones históricas del 7602 para este ensayo. El build predeterminado Turbopack del candidato local final pasó; la anotación anterior de Webpack describe aquella ejecución. Esta nota no autoriza despliegue, suscripción ni migración compartida.
