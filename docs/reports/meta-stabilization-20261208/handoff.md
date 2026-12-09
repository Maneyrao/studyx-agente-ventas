# Actualización del 9/12 — habilitación general

La rama incorpora ahora la opción de abrir los cuatro bloques a participantes verificados de la misma línea pública. La entrega del 8/12 que sigue es histórica. **Aplicar también la octava migración `20261209010001_whatsapp_public_media_recovery.sql`** tras las siete anteriores. Primero probar el 4497. Luego reemplazar el participante por `"mode":"public"` con fecha de apertura nueva en la variable de estabilización. Conservar el selector comercial. [Procedimiento vigente, permisos y reversión](../../runbooks/studyx-meta-sigma.md#apertura-del-piloto-y-de-toda-la-línea-por-bloque).

# Handoff — estabilización WhatsApp 4375

Entrega documental del 8/12/2026. Rama `codex/meta-integracion-4375`, candidato verificado `82dd583`, base `7e8ae7d`. Se conservan **brain 219 y prompt 130**, con planner comercial apagado. [Paridad A–I](../studyx-meta-parity.md), [runbook Sigma](../../runbooks/studyx-meta-sigma.md), [plan original](inputs/StudyX-plan-integral-Meta-4375-Codex.md).

**Candidato verificado: `82dd583`; verificación local concluida.** [Evidencia completa](verification.md). El SHA de entrega de la rama puede incluir documentación posterior sin cambios de código. Sólo se acreditan pruebas locales con proveedores interceptados. No hubo despliegue, apertura productiva, IA real, mensajes/llamadas externas, cobros ni altas reales. No se afirma aceptación comercial ni naturalidad.

## Migraciones aditivas

Consultar el historial real y aplicar **sólo las faltantes**, en orden, con el mecanismo habitual de Sigma. No ejecutar `roles.sql`, seeds o scripts locales de laboratorio sobre producción. Verificar los permisos runtime sin elevar el rol HTTP como atajo.

| Archivo en `supabase/migrations/` | Cambio |
|---|---|
| `20261208010001_whatsapp_stabilization_recovery.sql` | Fallos separados de esperas, causa/asentamiento, settle/reapertura/ingestibilidad; `physical_send_completed_at` conserva la cerca `started` |
| `20261208010002_whatsapp_recovery_feedback.sql` | Feedback estructurado durable del lote |
| `20261208010003_whatsapp_receipt_application.sql` | Checkpoint del recibo sólo tras completar reporte y orígenes |
| `20261208010004_whatsapp_deferred_promotion_acceptance.sql` | Journal de aceptación exacta pendiente y excepción con prueba directa; append y regla normal conservados |
| `20261208010005_whatsapp_scoped_post_turn_claims.sql` | Claims Sheets/embeddings de 4 argumentos por scope; firmas de 3 intactas |
| `20261208010006_whatsapp_transient_media_continuity.sql` | Prueba durable de sucesor válido para diferir medios transitorios nuevos |
| `20261208010007_whatsapp_continuation_scan_progress.sql` | Checkpoint operativo por decisión/scope/revisión para evitar starvation de continuaciones inciertas; sin cola ni ejecutor nuevo |

Ensayo preparatorio: fresh literal PostgreSQL17, **142 archivos** (roles+140 migraciones+seed); upgrade 01–06 sobre plantilla 7e8; columnas/funciones nuevas y permisos equivalentes. Código anterior 7e8 sobre upgrade: **21/21**, únicamente inbox-recovery/direct-turn, con preload externo bloqueado. [Detalle y hash de evidencia](../studyx-meta-parity.md#ensayo-de-migraciones-y-reversión-compatible). No extrapolar21 casos a todos los servicios. El intento fresh en clúster compartido se abandonó ante roles globales existentes; el ensayo completo usó otro clúster limpio sin adaptar SQL. El inventario final agrega07: **141 migraciones y143 archivos** en fresh. La migración 07 se aplicó después en ambas bases, con fuente y ACL iguales; el rol runtime puede ejecutar la función y no escribir la tabla directamente. El código 7e8 volvió a pasar 21/21 con el esquema final de siete migraciones. [Addendum](evidence/migration-rehearsal-07-rollback.json).

## Variables sin secretos

No copiar valores privados a chat, tickets, comandos compartidos o logs. Ejecutar `node --import tsx scripts/inspect-whatsapp-configuration.mts` dentro del proceso objetivo y revisar `GET /api/ready/whatsapp` con autenticación del operador. Esto comprueba presencia/coherencia, ruta, esquema y permisos; no saldo o autorización de proveedores remotos. [Inventario funcional vigente](../../runbooks/studyx-meta-sigma.md#configuración-efectiva-sin-valores-privados).

| Capacidad | Variables existentes que verificar/conservar |
|---|---|
| Base/modelo | `DATABASE_URL`, `BUSINESS_WORKSPACE_SLUG`, `CRON_SECRET`, `STUDYX_SIGNING_SECRET`, `ORCHESTRATOR_API_KEY`, `ORCHESTRATOR_KEY_ID`; `AGENT_A_BRAIN_V1_ENABLED=true`, `AGENT_A_BRAIN_V1_SHADOW` apagada, `AGENT_A_PLANNERLESS_V2=true`, `DEEPSEEK_API_KEY`, modelo efectivo `DEEPSEEK_MODEL=deepseek-v4-flash` |
| Canal/selector público | `STUDYX_WHATSAPP_CAPTURE_ENABLED`, `STUDYX_WHATSAPP_DIRECT_ENABLED`, `STUDYX_WHATSAPP_PUBLIC_ENABLED`, `STUDYX_WHATSAPP_PILOT_SCOPE_JSON`; `WHATSAPP_CLOUD_APP_SECRET`, `WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN`, `WHATSAPP_CLOUD_ACCESS_TOKEN`, `WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID`, `WHATSAPP_CLOUD_PHONE_NUMBER_ID`, `WHATSAPP_CLOUD_GRAPH_API_VERSION` |
| Audio/imagen | `AUDIO_TRANSCRIPTION_PRIMARY_PROVIDER`, `AUDIO_TRANSCRIPTION_FALLBACK_PROVIDER`, `GROQ_API_KEY`, `GEMINI_API_KEY`, `GEMINI_TRANSCRIPTION_MODEL` y los modelos efectivos del proveedor seleccionado |
| Materiales | `STUDYX_PUBLIC_ASSET_BASE_URL`; build: `STUDYX_PROGRAMS_SOURCE_DIR`, `STUDYX_MATERIAL_IMAGES_DIR` o archivos staged válidos |
| Voz/agenda | `VOICE_PROVIDER`; Xendra: `XENDRA_CALL_URL`, `XENDRA_ORCHESTRATOR_SECRET`; Retell: configuración vigente API/agente/LLM/versiones/origen; `RETELL_TOOLS_SECRET`, `STUDYX_CALL_APPOINTMENTS_ENABLED`; plantilla aprobada de esa línea si corresponde |
| Pago/alta | `STRIPE_WEBHOOK_SECRET`, `PAYMENT_LINK_12M`, `PAYMENT_LINK_6M`, `PAYMENT_LINK_CONTADO`; configuración vigente `CENTRAL_CARGA_*`, firma/corte temporal, bonus y fulfillment. Entornos de prueba separados |
| Postventa | `POST_SALE_ENABLED`, `POST_SALE_CAMPUS_URL`, `POST_SALE_ADMIN_EMAIL`, `CENTRAL_CARGA_INITIAL_PASSWORD` y contactos oficiales vigentes. No exponer contraseña en evidencia |
| CRM/memoria | `GOOGLE_SHEETS_CLIENT_EMAIL`, `GOOGLE_SHEETS_PRIVATE_KEY`, `GOOGLE_SHEETS_SPREADSHEET_ID`, `GOOGLE_SHEETS_TAB_NAME`, `GEMINI_API_KEY` y modelos efectivos |

Nuevas variables de estabilización:

- `STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON`: independiente del selector público; un participante verificado, workspace/WABA/línea, `enabledAt` y bloques `calls`, `commerce`, `post_turn`, `media_recovery`. Vacío/inválido cierra nuevas continuaciones. No existe bloque `receipts`: evidencia histórica no autoriza efectos. Operaciones anteriores a la apertura quedan fuera.
- `STUDYX_WHATSAPP_EXPECTED_ROUTE_REVISION`: opcional, detecta en readiness una revisión de ruta distinta de la esperada; cada operación conserva sus guards de dueño/revisión.
- `STUDYX_REPAIR_DATABASE_URL`: conexión explícita del CLI de reparación del operador; no requiere configuración permanente de la aplicación.

Sólo laboratorio: `TEST_DATABASE_URL`, `STUDYX_PILOT_DATABASE_MARKER`, y opcional `STUDYX_PILOT_DOCKER_CONTAINER`. No transportar marcas, tablas `meta_test_setup`, credenciales sintéticas ni harnesses temporales a Sigma.

## Despliegue y apertura

1. Lucas revisa e integra el candidato definitivo en main y registra SHA. La entrega conserva brain 219/prompt 130. La rama `codex/meta-integracion-4375` tiene despliegue Git desactivado en `vercel.json`; conservar esa protección y la política vigente de main.
2. Aplicar sólo migraciones 01–07 faltantes antes del backend que las requiere. Comprobar columnas/RPC/permisos con rol runtime y readiness; mantener cerrados los bloques nuevos hasta preparar el participante.
3. Construir con fuentes compartidas de `botpress-agent` y material staged. No borrar esas carpetas ni publicar otro bot/proyecto como parte de esta entrega. Ejecutar `scripts/verify-course-material-urls.mts` contra el despliegue autorizado y exigir cero faltantes de las114 rutas.
4. Conservar webhooks, suscripciones y rutas públicas vigentes4375/7602. No hay cambio de credenciales, Xendra o webhook por defecto. Comprobar SHA en salud y readiness directo autenticado, más capacidades opcionales del recorrido.
5. Confirmar ejecución **efectiva**, autenticación y presupuesto/ejecutor de los crons declarados: `/api/cron/whatsapp-recovery`, `/api/cron/call-appointments`, `/api/cron/whatsapp-commercial-followups` cada minuto; mantener los demás horarios de proyección, memoria, posllamada y Central. Declaración Git no prueba scheduler alojado.
6. Abrir sólo participante/bloques acordados con `enabledAt` nuevo y revisión vigente. No convertir el selector público4375 en un piloto exclusivo ni barrer historia al abrir. Post-turn usa colas existentes por lote/decisión; CRM/memoria no dependen de aceptación física de salida. La revisión final verificó la revalidación de permisos antes del callback post-turn y el progreso del checkpoint 07.

## Prueba 4497→4375

Lucas y el participante autorizado registran IDs técnicos, SHA, revisión y horarios sin publicar datos privados. Sólo operaciones nuevas posteriores a la apertura.

1. Conversación nueva: texto/ráfaga, audio, caption comercial y material solicitado. Verificar typing visible, continuidad, PDF+imagen y texto. Separar aceptación HTTP de entrega/lectura física.
2. Oferta nueva y aceptación antes/después del recibo: conservar ciclo/versión/curso, sin regalo extra ni otro checkout automático. Probar plan/link/reenvío exacto sólo con pago comprobablemente seguro e impago.
3. Llamada consentida, datos escritos y disponibilidad actual: un solo intento al destino autorizado. Cita en recorrido separado, confirmación escrita vinculada al recordatorio; silencio **no marca**. Resumen posllamada sólo con permiso de B.
4. Stripe/Central **de prueba aislados**, pago/matrícula de prueba y bienvenida por cuenta creada/existente y paquete efectivo. Sin aislamiento comprobado, no ejecutar ese recorrido.
5. Confirmar UTM/CRM, candidatos→memorias→vectores y seguimiento acordado nuevo. Fallos de Sheets/embeddings no deben demorar ni duplicar la salida.
6. Medir captura→inicio de trabajo→typing solicitado/visible→respuesta→entrega y recuperación. Los tiempos sintéticos locales no son latencia esperada de Sigma. Revisar la conversación con modelo real antes de afirmar naturalidad o aceptación comercial.

No se prescribe un reset real nuevo: si hace falta, seguir el alcance/procedimiento autorizado preservando pagos, matrículas, Central y trazabilidad. Identidad sin teléfono verificable queda retenida; no inventar números.

## Rollback y contención

Ante doble envío, llamada sin consentimiento, cruce de contactos o cobro incorrecto, cerrar sólo el bloque afectado y preservar captura, decisión, intento, IDs del proveedor y causa. `accepted`/`uncertain` no se reenvían a ciegas: primero conciliar evidencia exacta. La evidencia de recibos se registra aunque se cierre su continuación.

Volver al código anterior compatible **sin bajar columnas ni borrar journals/recibos/colas**, ni hacer replay histórico. El ensayo21/21 acredita esos recorridos7e8 con el esquema ampliado, no todos los proveedores de Sigma. Conservar dueño/revisión y rutas Botpress/Meta; no cambiar webhooks ni propietarios a ciegas como sustituto de rollback. Pago, alta y notificación son efectos separados; no deshacer ni duplicar efectos externos al cambiar código.

## CLI de reparación controlada

Fuentes revisadas: `scripts/repair-whatsapp-operation.mts` y `src/features/messaging/application/controlled-whatsapp-repair.ts`. No carga archivos de entorno; exige `STUDYX_REPAIR_DATABASE_URL` explícita. Argumentos permitidos exclusivamente `--scope-file <archivo>`, `--apply`, `--approve <fingerprint>`; rechaza desconocidos/duplicados. Archivo privado, sin secretos entre sus campos.

Dry-run, transacción sólo lectura:

```sh
node --import tsx scripts/repair-whatsapp-operation.mts --scope-file '<archivo-privado.json>'
```

Aplicación sólo tras revisar la salida y contar con autorización específica para reparar esa identidad:

```sh
node --import tsx scripts/repair-whatsapp-operation.mts \
  --scope-file '<mismo-archivo-privado.json>' --apply --approve '<review_fingerprint-del-dry-run>'
```

`--approve` sin `--apply` se rechaza. El fingerprint SHA256 corresponde al objeto parseado exacto; no evita revalidar. Campos comunes: `workspaceId` UUID, `wabaId` y `phoneNumberId` numéricos como strings, `revision` entera positiva, `expectedCount:1`, `action`. Ruta sólo `meta`/`paused`, revisión exacta; sentencia 3s/candado 1s; apply bloquea la ruta. Sólo dos acciones:

- `cancel_unattempted_call`: agrega `callId` UUID y `expectedRequestedAt` ISO exacto. Exige ausencia de provider_call_id, lease, eventos posteriores a requested e intención reservada/enviándose/incierta. Cancela con causa auditada; nunca libera un posible intento físico ni llama.
- `bind_verified_legacy`: agrega `integrationId`, `canonicalThreadId` UUID y `senderId` numérico sin “+”. Exige vínculo/evento inbound Botpress de integración/línea y teléfono exactos; rechaza ambigüedad/colisión. No busca ni fusiona contactos por teléfono.

La repetición de la misma reparación ya aplicada devuelve replay. No es reparador general: no manda mensajes, llama, cobra, matricula, agrega bonos, reproduce colas ni elimina incertidumbre. `diagnose-whatsapp-scope.mts` sigue sólo lectura y sin `--apply`. **No se ejecutaron reparaciones históricas reales.**

## Mensaje listo para Lucas

> Lucas: revisá e integrá en main el SHA definitivo indicado por el coordinador y desplegalo en Sigma conservando brain 219/prompt 130. Comprobá migraciones 01–07 faltantes, permisos runtime, variables privadas, materiales y ejecución efectiva de crons. Conservá webhooks, suscripciones y rutas4375/7602; no hace falta cambiar Xendra ni credenciales por defecto. Abrí sólo el participante4497 y bloques acordados con fecha nueva, sin barrer historia ni restringir al público. Coordiná los recorridos nuevos4497→4375, voz/agenda y Stripe/Central de prueba aislados; registrá SHA, revisión, IDs, entregas y tiempos. Ante duplicación, cruce, llamada no consentida o cobro incorrecto cerrá el bloque afectado, preservá evidencia y volvé al código compatible sin revertir datos/efectos externos. No ejecutes reparaciones históricas sin dry-run revisado y autorización específica. La verificación local de ingeniería está concluida; configuración/programación efectiva de Sigma y prueba real quedan de tu lado.
