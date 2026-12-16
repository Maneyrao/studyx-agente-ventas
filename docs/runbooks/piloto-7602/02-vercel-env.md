> REEMPLAZADO en la copia del piloto. No ejecutar ni vincular un contacto de Sigma. Ver ../activacion-7602/README.md.

# Piloto 7602 -- variables de entorno de Vercel

Proyecto: `studyx-emma-piloto-7602` (`prj_s3CDh2JO21dR2ZXSEQHHoWDEjQCD`). Este documento solo nombra variables y
valores NO secretos. Los secretos los carga el dueno; nunca se copian a este repo ni a un chat.
Base compartida con produccion (Sigma): por eso el piloto debe tomar SOLO su linea. Cada fila indica la fuente
en el codigo.

Convenciones: **BORRAR** = no debe existir en el proyecto del piloto. **ANTES** = debe estar cargada antes del
deploy de esta rama (las variables solo aplican a deploys nuevos; el deploy viejo sigue con las suyas hasta que se
promueve el nuevo, pero el nuevo ya tomaria la base de produccion con lo que tenga cargado).

## A. Aislamiento de la base compartida (todas ANTES del deploy)

| Variable | Valor requerido | Por que |
|---|---|---|
| `WHATSAPP_CLOUD_PHONE_NUMBER_ID` | phone_number_id del piloto (empieza con 1313...) | Define la "linea" del despliegue: `loadDeploymentLine()` (`src/features/messaging/domain/deployment-line.ts:9-14`). Los crons filtran por `whatsapp_line_owns(..., phone, owns_legacy)`. Si falta, NO hay filtro y el piloto tocaria todas las filas de produccion. |
| `STUDYX_LEGACY_ROUTES_OWNER` | `false` | Por defecto es `true` (`deployment-line.ts:12`: cualquier valor distinto de `false`). Con `true` el piloto reclamaria las filas SIN ruta Meta (heredadas) de produccion: citas, followups, pagos, post-venta. En `false` solo toma contactos con identidad en su linea (`20261214020002_line_scoped_claims.sql:8-27`). En produccion debe quedar `true` o sin definir (verificar con Lucas que NO este en `false`, o esas filas quedarian sin dueno). |
| `WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID` | WABA del piloto (solo digitos) | La captura y el claim se acotan a (workspace, WABA, phone) (`src/app/api/webhooks/whatsapp/route.ts:19-27`). Debe ser distinta de 285693... (produccion). |
| `BUSINESS_WORKSPACE_SLUG` | `studyx` (mismo slug que produccion) | `loadBusinessWorkspaceConfig`; el uuid que sale de este slug debe coincidir con `workspaceId` del scope JSON. |
| `DATABASE_URL` | misma cadena del pooler (Supavisor, puerto 6543) que usa produccion, rol `orchestrator_role` | Decision del dueno. Secreto: lo carga el dueno / Lucas (copiar de produccion, no pegar en chat). Se cambia JUNTO con el resto, en el mismo deploy. |
| `DB_POOL_MAX` | `1` (o `2`) | El pooler es compartido; `src/lib/db/orchestrator.ts` usa 1 por defecto. No subirlo. |
| `CRON_SECRET` | secreto NUEVO, distinto al de produccion | Autoriza `/api/ready/whatsapp` y los crons del piloto. Distinto para que un cron/URL de produccion nunca pueda activar el piloto. Secreto: lo carga el dueno. |

## B. Linea y alcance del piloto

| Variable | Valor requerido | Por que |
|---|---|---|
| `STUDYX_WHATSAPP_CAPTURE_ENABLED` | `true` | Sin esto el webhook responde 404 (`route.ts:17`). Seguro solo si Meta aun no apunta al piloto (ver 03-pasos). |
| `STUDYX_WHATSAPP_DIRECT_ENABLED` | `true` | Con `false` las capturas de mensaje quedan en cuarentena `PILOT_CAPTURE_SCOPE` y no se reprocesan al encender (`postgres-whatsapp-webhook-inbox.ts:23,50`). Encender desde el primer deploy; la proteccion es el scope y que Meta no apunte aun. |
| `STUDYX_WHATSAPP_PUBLIC_ENABLED` | **sin definir** (o `false`) | Debe ser coherente con el scope: scope de participante + `true` = `MODE_FLAG_MISMATCH` (`whatsapp-pilot-policy.ts:41-43`) y el piloto queda inerte. |
| `STUDYX_WHATSAPP_PILOT_SCOPE_JSON` | ver formato abajo | Solo el participante 4497 puede disparar turnos y recibir salida (`whatsapp-pilot-policy.ts:9-18,53-60`). Cualquier error => `invalid` => todo denegado (falla cerrado). |
| `STUDYX_WHATSAPP_EXPECTED_ROUTE_REVISION` | revision que imprime `01-lucas-sql.sql` (columna `revision_para_EXPECTED_ROUTE_REVISION`; `1` si la ruta es nueva) | `/api/ready/whatsapp` falla `direct_route` si la revision no coincide (`whatsapp-direct-readiness.ts`). Es una trampa util: detecta que alguien cambio la ruta. |
| `STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON` | **sin definir** en la primera prueba | Abre continuaciones (`calls`, `commerce`, `post_turn`, `media_recovery`) para el mismo participante; check no obligatorio (`whatsapp-direct-readiness.ts`). Formato si se quiere probar: `{"workspaceId":"<uuid>","wabaId":"<waba>","phoneNumberId":"<phone>","participantPhoneE164":"+<E164>","enabledAt":"2026-12-17T00:00:00-03:00","blocks":["post_turn"]}` (`whatsapp-stabilization-policy.ts:7-14`). Debe coincidir exacto con el scope principal. |
| `WHATSAPP_CLOUD_APP_SECRET` | secreto de la app Meta del 7602 | HMAC del POST. Secreto: dueno. |
| `WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN` | token NUEVO dedicado al piloto | Challenge del GET. Se carga igual en la app Meta. Secreto: dueno. |
| `WHATSAPP_CLOUD_ACCESS_TOKEN` | token de la WABA del piloto | Salida Graph API. Secreto: dueno. No reutilizar el de produccion. |
| `WHATSAPP_CLOUD_GRAPH_API_VERSION` | la misma que usa produccion (p.ej. `v26.0`) | Version fija. |
| `STUDYX_PUBLIC_ASSET_BASE_URL` | `https://<dominio-piloto>` | Origen de PDF/imagenes de materiales; check no obligatorio. |

### Formato exacto de `STUDYX_WHATSAPP_PILOT_SCOPE_JSON`

Un solo objeto JSON, sin claves duplicadas, claves estrictas (se rechaza cualquier clave extra), una linea:

```json
{"workspaceId":"<UUID impreso por 01-lucas-sql.sql>","wabaId":"<WABA del piloto>","phoneNumberId":"<phone_number_id del piloto>","participantPhoneE164":"+<numero completo E.164 del 4497>","allowedEffects":["turn","message","media"]}
```

- `workspaceId`: UUID (zod `.uuid()`); `wabaId` y `phoneNumberId`: solo digitos; `participantPhoneE164`: `^\+[1-9][0-9]{7,14}$`
  (con `+`, numero completo, nunca el sufijo 4497) (`whatsapp-pilot-policy.ts:7-16`).
- `allowedEffects`: no vacio, sin repetidos, valores de `turn|message|media|call|payment|enrollment|post_sale|followup|projection`.
  Primera prueba: solo `turn`, `message`, `media`. `turn` es obligatorio para que la captura sea elegible
  (`postgres-whatsapp-webhook-inbox.ts:23`). No agregar `payment`/`enrollment`/`post_sale`/`followup`/`projection`/`call` sin decision aparte.
- NO incluir `mode` (eso es el canal publico).
- El mismo participante, sin `+`, es lo que se pasa al claim (`postgres-whatsapp-inbox-jobs.ts:68`); no hay que cargarlo en la base.

## C. Motor de Emma (obligatorio para responder)

Readiness exige (`src/features/observability/domain/whatsapp-direct-readiness.ts:11-17`):

| Variable | Valor | Nota |
|---|---|---|
| `AGENT_A_BRAIN_V1_ENABLED` | `true` | |
| `AGENT_A_BRAIN_V1_SHADOW` | sin definir o `false` | `true` junto a ENABLED = invalido. |
| `AGENT_A_PLANNERLESS_V2` | `true` | |
| `DEEPSEEK_MODEL` | `deepseek-v4-flash` (o sin definir) | Cualquier otro valor falla readiness. |
| `DEEPSEEK_API_KEY` | secreto (dueno) | Copiar de la fuente que el dueno defina; no exportar en claro. |
| `STUDYX_SIGNING_SECRET`, `ORCHESTRATOR_API_KEY`, `ORCHESTRATOR_KEY_ID` | copiar de produccion (secretos; dueno/Lucas) | Parte de `AGENT_A_BASE_REQUIRED_ENVIRONMENT` (`src/lib/config.ts:136-143`). |
| `GEMINI_API_KEY` (+ `GEMINI_TRANSCRIPTION_MODEL`), `GROQ_API_KEY` (+ `GROQ_TRANSCRIPTION_MODEL`), `AUDIO_TRANSCRIPTION_PRIMARY_PROVIDER`/`FALLBACK_PROVIDER` | opcionales | Audio/imagen/embeddings; checks no obligatorios. Sin ellos Emma funciona solo con texto. |
| `STUDYX_SYSTEM_JOBS_EXECUTION` | sin definir | `off` vuelve a firmas viejas; no usar. |

## D. Efectos con dinero o terceros: sandbox o apagado

| Variable | Valor requerido | Por que |
|---|---|---|
| `PAYMENT_LINK_ENVIRONMENT` | `test` (ANTES del deploy) | Selecciona `PAYMENT_LINK_SANDBOX_*` en vez de links reales (`src/lib/config.ts:158-176`). Sin definir equivale a `live`. |
| `PAYMENT_LINK_SANDBOX_12M`, `_6M`, `_CONTADO` | links de Stripe en modo test | Obligatorias con `test` (readiness base). Dueno. |
| `PAYMENT_LINK_12M`, `PAYMENT_LINK_6M`, `PAYMENT_LINK_CONTADO` | **BORRAR** | Links live; con selector `test` no se usan, pero no deben existir en el piloto. |
| `PAYMENT_PROVIDER` | sin definir (`fake`, el default) o `stripe_test` | `stripe_live` lanza `STRIPE_LIVE_DISABLED` y `stripe_test` rechaza claves `sk_live`/`rk_live` (`src/lib/config.ts:262-290`). Con `stripe_test` exige `STRIPE_SECRET_KEY` (`sk_test_`), `STRIPE_WEBHOOK_SECRET`, `STRIPE_SUCCESS_URL`, `STRIPE_CANCEL_URL`. |
| `STRIPE_SANDBOX_SECRET_KEY`, `STRIPE_SANDBOX_WEBHOOK_SECRET` | claves `sk_test_` / `whsec_` de sandbox (dueno) | El reconciliador sandbox solo arranca con clave test (`background-jobs.ts`). |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_VERIFICATION_SECRET`, `PAYMENT_LINK_STRIPE_VERIFICATION` | solo valores de modo test (`sk_test_`, `whsec_` del endpoint de prueba del piloto); si hoy tienen valores live: **BORRAR** | No deben poder tocar pagos reales. El webhook de Stripe del piloto es otro endpoint (`/api/webhooks/payments/stripe/sandbox`), con su propio secreto. |
| `GOOGLE_SHEETS_CLIENT_EMAIL`, `GOOGLE_SHEETS_PRIVATE_KEY`, `GOOGLE_SHEETS_SPREADSHEET_ID`, `GOOGLE_SHEETS_TAB_NAME`, `GOOGLE_SHEETS_SANDBOX_CONTACT_ID`, `GOOGLE_APPLICATION_CREDENTIALS` | **BORRAR** (ANTES del deploy) | El unico gate es el candado sandbox por contacto (`google-sheets-provider.ts:58-80`, solo protege contactos en `sandbox_identities`); no hay gate por entorno: `buildAuth()` usa esas credenciales o ADC (`:22-36`). Sin credenciales no se escribe. El barrido de proyecciones (`sweep-payment-projections.ts`) NO filtra por linea: ver riesgo R2. |
| `CENTRAL_CARGA_ENABLED` | `false` en la primera prueba (el flujo de pago no esta en `allowedEffects`) | Si luego se prueba: `true` con `CENTRAL_CARGA_ENVIRONMENT=test`, `CENTRAL_CARGA_ALLOW_SANDBOX_CONTACTS=true`, `CENTRAL_CARGA_BASE_URL` (sandbox de Central), `CENTRAL_CARGA_SIGNING_SECRET` (sandbox), `CENTRAL_CARGA_ENROLL_PAID_AFTER` (fecha de hoy, para no matricular ventas viejas), opcional `CENTRAL_CARGA_SANDBOX_LIVE_UNTIL` (`central-carga/config.ts:100-135`). El worker filtra por linea (`worker.ts:134`). |
| `CENTRAL_CARGA_BONUS_ENABLED` y `CENTRAL_CARGA_BONUS_*` | sin definir / `false` | |
| `POST_SALE_ENABLED` | `false` (y borrar `POST_SALE_*`, `CENTRAL_CARGA_INITIAL_PASSWORD`) | Post-venta envia accesos reales por Meta. Si se prueba despues: `true` exige `PAYMENT_LINK_ENVIRONMENT=test` y `CENTRAL_CARGA_ENROLL_PAID_AFTER` valido (`post-sale/service.ts:41-48`). |
| `STUDYX_CHAT_FOLLOWUPS_ENABLED` | `false` / sin definir | Seguimientos por chat salen de un cron por minuto (`call-appointments`); no probar en la primera ventana. Requeriria `followup` en `allowedEffects`. |
| `STUDYX_CALL_APPOINTMENTS_ENABLED` | `false` / sin definir | |
| `STUDYX_SILENCE_CALL_OFFERS_ENABLED` | `false` / sin definir | |
| `STUDYX_SILENCE_CALL_PHONE_NUMBER_ID` | **sin definir** (si se prueba silencio: el phone_number_id del piloto, jamas el de produccion) | `call-appointments/route.ts:30`. |
| `STUDYX_CALL_APPOINTMENT_BOT_PHONE_NUMBER_ID`, `STUDYX_CALL_APPOINTMENT_TEMPLATE_*` | sin definir | |
| `VOICE_PROVIDER` | sin definir (default `telegram_sandbox`, `request-call.ts:194`) | Si queda en `xendra`/`retell` con credenciales, el piloto podria originar llamadas reales. |
| `XENDRA_*`, `RETELL_*` (incl. `RETELL_TOOLS_SECRET`, `RETELL_RECOVERY_API_KEY`) | **BORRAR** | Llamadas reales. `RETELL_TOOLS_SECRET` solo se carga si se prueba voz, con un secreto propio. |
| `STUDYX_ZELLE_ENABLED`, `ZELLE_*` | **BORRAR** / `false` | Notificaciones de pagos Zelle manuales (cron `zelle-notifications`). |
| `OPS_ALERT_TELEGRAM_BOT_TOKEN`, `OPS_ALERT_TELEGRAM_CHAT_ID` | **BORRAR** (o un chat de pruebas distinto) | Alertas duplicadas de los mismos datos compartidos a la guardia de produccion. |
| `STUDYX_META_TEST_RECIPIENTS` | sin definir | Lista de destinatarios de pruebas restringidas; no mezclar con el scope. |
| `STUDYX_RELEASE_SHA` | SHA del commit desplegado (opcional) | Trazabilidad. |

## E. Que debe cambiarse ANTES del deploy (para que nada del piloto toque produccion)

Todo lo de A, B, C, D esta cargado en el proyecto del piloto, y en particular, de forma obligatoria:

1. `WHATSAPP_CLOUD_PHONE_NUMBER_ID` = numero del piloto (sin esto: sin filtro de linea).
2. `STUDYX_LEGACY_ROUTES_OWNER=false`.
3. `PAYMENT_LINK_ENVIRONMENT=test` y borrados los `PAYMENT_LINK_*` live / `STRIPE_*` live.
4. Borrados `GOOGLE_SHEETS_*`, `GOOGLE_APPLICATION_CREDENTIALS`, `XENDRA_*`, `RETELL_*`, `ZELLE_*`, `OPS_ALERT_*`.
5. `POST_SALE_ENABLED`, `CENTRAL_CARGA_ENABLED`, `STUDYX_CALL_APPOINTMENTS_ENABLED`, `STUDYX_SILENCE_CALL_OFFERS_ENABLED`, `STUDYX_CHAT_FOLLOWUPS_ENABLED` en `false`/sin definir.
6. `STUDYX_WHATSAPP_PILOT_SCOPE_JSON` valido y completo.
7. `CRON_SECRET` propio.
8. `DATABASE_URL` (misma base) es lo ULTIMO que se carga: asi el codigo nuevo nunca corre contra la base de produccion con valores heredados.

El codigo VIEJO que hoy corre en el piloto no debe apuntar a la base de produccion en ningun momento: si el piloto actual tiene
otra `DATABASE_URL`, esa NO se cambia hasta el paso del deploy (ver 03-pasos). Razon: el codigo viejo no conoce `whatsapp_line_owns`
ni el alcance de piloto (p.ej. `quarantinePilotEffectQueue`, `postgres-whatsapp-pilot-policy.ts:108-130`, pone en
cuarentena pagos/proyecciones de otras lineas si el filtro de linea no esta).

## F. Riesgos de aislamiento que el codigo NO resuelve (decision antes de activar)

- **R1. Crons del `vercel.json` de esta rama.** Define 13 crons, la mayoria cada minuto (`whatsapp-recovery`, `call-appointments`,
  `whatsapp-commercial-followups`, `ops-alerts`, ...). El plan Hobby solo admite crons diarios: el deploy de esta rama en el
  proyecto del piloto sera rechazado, o hay que usar una variante con los 3 crons diarios actuales (rama de despliegue, ver 03).
  Sin el cron por minuto `whatsapp-recovery`, el piloto solo procesa turnos por el `after()` del webhook; un turno trabado
  no se recupera solo (disparar a mano con `Authorization: Bearer $CRON_SECRET`).
- **R2. `sweep-payment-projections.ts` no filtra por linea** y corre dentro del cron `call-appointments` (minuto). Aunque no haya
  credenciales de Sheets, escribe en `studyx_private.payment_projection_sweep_attempts` (tabla compartida) y retrasa el
  reintento de ventas de produccion. Mitigacion: el piloto NO debe correr el cron `call-appointments` (`vercel.json` del piloto sin ese cron).
- **R3. Heartbeat de readiness.** `/api/ready/whatsapp` lee `studyx_private.cron_runs name='whatsapp-recovery'`, que es global:
  el cron de produccion lo mantiene fresco, asi que el check del piloto puede dar verde aunque el piloto no tenga cron.
- **R4. Contacto del 4497 preexistente.** Si ese numero ya hablo con produccion, el primer turno queda retenido con
  `DIRECT_IDENTITY_UNRESOLVED` hasta correr el bloque de enlace de `01-lucas-sql.sql` (`-v participant_e164=+...`). Eso reutiliza
  el contacto (resumen, memoria, historial) de produccion en el piloto.
- **R5. Participante nulo.** Sin `participantPhoneE164` valido, `whatsapp_pilot_quarantine` retiene todo
  (`20261216080005_fence_denied_pilot_backlog.sql:15-18`): es el modo seguro, no un error.
