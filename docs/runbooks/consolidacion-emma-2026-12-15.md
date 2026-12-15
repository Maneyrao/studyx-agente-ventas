# Integración, despliegue y reversión — Emma consolidada

Documento para Lucas. **Esta entrega no actualizó StudyX en producción, no aplicó migraciones remotas, no modificó las conexiones del 4375/7602 ni ejecutó llamadas, mensajes, correos, cobros o altas reales.** Zelle permanece apagado. El push solicitado sólo publica Git en el fork personal. vercel.json desactiva el despliegue Git automático exclusivamente para esta rama mediante git.deploymentEnabled; conserva las otras entradas y todos los crons ([contrato Vercel](https://vercel.com/docs/project-configuration/git-configuration)).

## Revisión de Git sin pisar trabajo

Lucas puede obtener la rama en un worktree nuevo. Si el remoto ya existe, verificar su URL y reutilizarlo; no reemplazarlo a ciegas.

```sh
git remote add thiago-consol https://github.com/Maneyrao/studyx-agente-ventas.git
git fetch thiago-consol claude/consolidacion-emma-auditoria
git worktree add -b review/emma-consolidada ../studyx-emma-review FETCH_HEAD
```

Elegir ruta/nombre nuevos si ya existen. Revisar SHA de HEAD, informes y base fijada antes de integrar. Si la integración con main introduce cambios de código, conflictos resueltos con contenido distinto o prompts nuevos, repetir validación y revisión y actualizar el pin de procedencia; nunca desactivar su guard ni afirmar que el SHA anterior certifica código nuevo. El push a una rama que despliegue automáticamente debe esperar la ventana coordinada descrita abajo.

## Prerrequisitos externos

Antes de iniciar la publicación, revisar el [diagnóstico posterior del preflight](../reports/consolidacion-emma-2026-12-15/preflight-despliegue.md): la guarda de eventos fue corregida, pero persiste una diferencia real en `whatsapp.disabledChannels`. No modificar conexiones para resolverla. Usar el publisher actualizado por ruta absoluta desde el checkout de control, con CWD en la copia mutable; conservar la base runtime fijada y registrar por separado el SHA del tooling. El preflight completo todavía falla.

| Responsable | Confirmación necesaria |
|---|---|
| Lucas | Acordar pausa durable coordinada backend/Botpress; revisar rama/SHA de entrega, backup/PITR y permisos; migraciones aplicadas; proyecto Vercel correcto y ausencia de cron duplicado personal; variables y flags por su entorno. |
| Orbun / integración de telefonía | Confirmar con el responsable el contrato efectivo del proveedor, identidad/idempotencia y callback; esta rama no cambia sus conexiones. |
| Xendra / Retell | Contrato real con apellido/correo ausentes para llamada; PSTN y destino explícito; lookup/idempotencia por internal_call_id y tratamiento de eventos tardíos. Ausencia de eventos Xendra no demuestra que no hubo llamada. |
| Stripe | Links live: pago único 360,6×60,12×30 USD; modo correcto, sin cupón/impuesto/prueba que cambie monto; cuatro eventos checkout; secreto correcto y client_reference_id. Configurar fin de 6/12 ciclos para evitar cobro indefinido. Refunds/disputas y varias sesiones por referencia quedan en paquete3. |
| Central de Carga | URL/entorno/firma live, corte paid_after y sin puente sandbox activo; identidad real y bonificados. Confirmar explícitamente contrato externo provider=zelle antes de cualquier activación: ampliar nuestro enum local no lo demuestra. |
| Meta / operaciones | Plantilla aprobada de acceso fuera de24h, monitor externo/readiness, log drain y alertas Telegram. Needs_template/review/held requieren responsable humano. |

## Variables sin valores secretos

| Variable | Configuración o propósito |
|---|---|
| STUDYX_ZELLE_ENABLED | `false` por defecto; conservar así en esta entrega. |
| STUDYX_RELEASE_SHA / VERCEL_GIT_COMMIT_SHA | Registrar SHA del código construido. En deploy CLI, inyectar STUDYX_RELEASE_SHA verificado; Git aporta su SHA de checkout. Conservar aparte base fijada y hash del artefacto Botpress. |
| PAYMENT_LINK_ENVIRONMENT | `live` al salir a live; Zelle exige valor explícito `test` o `live`, nunca inventa entorno. |
| PAYMENT_LINK_CONTADO / PAYMENT_LINK_6M / PAYMENT_LINK_12M | Tres links del entorno correcto; no incluirlos en el mensaje a Lucas ni exponer credenciales. |
| STRIPE_WEBHOOK_SECRET | Secreto propio del endpoint/entorno; nunca reutilizar sandbox para live. |
| ZELLE_CONFIRM_SECRET | Segundo factor administrativo obligatorio; no incluir en URL, correo, logs o repositorio. |
| RESEND_API_KEY / ZELLE_NOTIFY_FROM / ZELLE_NOTIFY_EMAIL | Email administrativo obligatorio para futura activación; remitente verificado y destinatario autorizado. |
| ZELLE_CONFIRM_BASE_URL | Origen HTTPS explícito sin credenciales/path/query; sin fallback a otro proyecto. |
| OPS_ALERT_TELEGRAM_BOT_TOKEN / OPS_ALERT_TELEGRAM_CHAT_ID | Alertas y copia opcional de aviso; Telegram solo no habilita Zelle. |
| CENTRAL_CARGA_ENVIRONMENT / CENTRAL_CARGA_ENROLL_PAID_AFTER | Alinear entorno y corte autorizado. Mantener puente sandbox/live vacío/inactivo. |
| CENTRAL_CARGA_BONUS_ENABLED / COURSE_BONUS_FLOW_MODE / COURSE_BONUS_MAX_COURSES | Preservar las bonificaciones acordadas; rollout del entorno a cargo de Lucas. No cambiar paquetes históricos. |
| POST_SALE_OFFICIAL_WHATSAPP | Corregir al asesor oficial autorizado terminado4378; eliminar4372 de configuración externa. |
| XENDRA_AMBIGUOUS_EXPIRY_MINUTES | Umbral mínimo opcional,15min por defecto. Lookup real exige ausencia confirmada; error conserva fence. Xendra puede cerrar sin redial por NO_EVENTS_IN_WINDOW sin demostrar que no ocurrió una llamada. Revisar contrato y eventos tardíos. |
| STUDYX_CALL_APPOINTMENTS_ENABLED | Mantener `false`: ninguna agenda autoriza una llamada futura. |
| STUDYX_LANE_* | No activar por esta entrega; X-03/X-05 pendientes. No habilitar segunda línea ni cambiar4375/7602. |

Soporte vencido usa constante de3días, sin nueva variable. La política de contacto no agrega secretos. Conservar el provider_message_id real desde ingesta: nunca rellenar evidencia histórica ficticia para destrabar enlaces.

## Orden de migraciones

Primero inventariar cuáles ya están aplicadas; no repetir ciegamente migraciones no idempotentes. Conexión administrativa de Lucas, backup verificado y ventana de baja carga. Usar `psql -X -v ON_ERROR_STOP=1`; nunca aplicar desde esta sesión.

**Antes de las pendientes del15dic**, ejecutar `scripts/sql/prepare-whatsapp-indexes-concurrently.sql` en autocommit, fuera de BEGIN. Añade marcador y prepara los índices con CONCURRENTLY; reconstruye únicamente índices inválidos conocidos sobre la tabla esperada. Se verificaron repetición y recuperación local. No evita el costo del backfill de030001: medir cantidad de filas y vigilar carga/timeout antes de continuar.

Aplicar los archivos pendientes en orden lexicográfico:

1. `supabase/migrations/20261215010001_payment_requires_reconciliation.sql`
2. `supabase/migrations/20261215020001_post_sale_ambiguous_reconcile.sql`
3. `supabase/migrations/20261215030001_whatsapp_claim_unjobbed_index.sql`
4. `supabase/migrations/20261215030002_whatsapp_uncertain_waiting_cap.sql`
5. `supabase/migrations/20261215040001_whatsapp_release_quarantine.sql`
6. `supabase/migrations/20261215040002_ops_obligations.sql`
7. `supabase/migrations/20261215050001_ops_obligations_v2.sql`
8. `supabase/migrations/20261215050002_bound_public_quarantine.sql`
9. `supabase/migrations/20261216070001_contact_support_holds.sql`
10. `supabase/migrations/20261216080001_effects_quarantine_ops.sql`
11. `supabase/migrations/20261216080002_payment_projection_sweep_attempts.sql`
12. `supabase/migrations/20261216080003_bound_pilot_quarantine.sql`
13. `supabase/migrations/20261216080004_whatsapp_direct_batch_index.sql`
14. `supabase/migrations/20261216080005_fence_denied_pilot_backlog.sql`
15. `supabase/migrations/20261216090001_zelle_manual_payments.sql`
16. `supabase/migrations/20261216090002_zelle_durable_notifications.sql`
17. `supabase/migrations/20261216090003_zelle_conversation_action.sql`
18. `supabase/migrations/20261216100001_consolidated_ops_obligations.sql`
19. `supabase/migrations/20261216110001_checkout_revision_registration_name.sql`

`20261216080004` usa CREATE INDEX CONCURRENTLY: ejecutarlo standalone/autocommit; un runner que envuelve todo en transacción no es compatible con ese archivo. La migración final100001 debe quedar DESPUÉS de soporte070001, efectos080001 y avisos90002 para conservar TODOS los contadores. 90003 incorpora el contrato de acción Zelle antes de100001;110001 permite revisión por nombre confirmado además del correo. La revisión80003 fue corregida antes del primer push; preservar también80005 para bases locales que usaron la primera variante. Si80003 ya figura aplicada con el SHA original documentado, no reescribir historial ni reejecutarla para sustituirla: aplicar80005 y comprobar sus marcadores. Ver el registro de SHA256 en el informe de corrección.

No usar push-agent-loop-migrations.mjs para diciembre: su allowlist histórica es de septiembre. No reescribir migraciones ya aplicadas. Si una creación concurrente queda inválida, repetir preparación, comprobar indisvalid/indisready y luego readiness. El script comprueba tabla, columnas y valid/ready; NO compara exhaustivamente predicado, opclasses ni unicidad. Antes de continuar, revisar manualmente pg_get_indexdef y el predicado contra la definición esperada en los scripts/migraciones. Ante cualquier diferencia, detenerse; el script no elimina objetos válidos ajenos.

Después: verificar tablas de soporte/Zelle, columnas de avisos y job_enqueued_at, índices válidos, funciones y marcadores de required-schema. La readiness debe nombrar faltantes, no dar aprobación por mera existencia de una firma vieja.

## Publicación coordinada por Lucas

**No hay rolling compatibility certificada entre Botpress y backend de versiones distintas.** El Botpress desplegado f9d6183 rechaza el campo nuevo call_intake_readiness.payment_requirements por su schema estricto; el backend anterior rechaza propuestas nuevas de soporte/Zelle. Zelle apagado no elimina esa incompatibilidad. Los59casos N-1 prueban código anterior sobre esquema nuevo, no clientes/backend mixtos.

1. Revisar entregables y resolver bloqueos financieros/externos. Lucas debe acordar y comprobar una pausa durable de procesamiento del canal Botpress: conservar captura entrante y evitar nuevos claims. Mantener conexiones 4375/7602. **No usar STUDYX_WHATSAPP_DIRECT_ENABLED=false ni scope vacío como pausa**, porque vuelven capturas no elegibles o las mandan a cuarentena.
2. Esperar terminación de leases en vuelo y verificar que no hay turnos procesándose. Si hace falta fencing, usar exclusivamente un procedimiento auditado y reconciliar resultados inciertos; nunca liberar leases financieros, de llamadas o de envíos inciertos para acelerar la ventana. Si no existe mecanismo de pausa durable verificado, **no iniciar rollout**: Lucas debe resolver esa dependencia o un bridge de compatibilidad probado.
3. Durante esa ventana: migraciones/índices pendientes primero; backend candidato después; Botpress brain v229/canónico v135 de la misma base por último. Mantener Zelle, agenda automática y lanes apagados; no modificar conexiones. Seguir [release-agent-a.md](release-agent-a.md) y las herramientas que preservan conexiones; no publicar un artefacto de otra rama.
4. Verificar schemas, procedencia, readiness, obligaciones y smoke sin efectos operativos. El heartbeat recovery puede tardar el primer minuto. Resolver pendientes con responsables, monitor externo y cron único antes de reanudar procesamiento.
5. Reanudar con el protocolo de pausa ya comprobado. Cualquier canary con llamada/mensaje/cobro real requiere autorización de Lucas/dueño aparte; no se hizo aquí. Para WhatsApp directo, el backend usa el mismo brain; no mezclarlo con módulos generados anteriores.

La base fijada para preparar fuentes es 2d792ca40af6a7672e1731605ad7a5276e8ba4d9; incluye el código consolidado completo, protección de claves legacy en Sheets, preservación del harness y bloqueo de autodeploy de esta rama. La herramienta local de preparación exige árbol limpio y un directorio de salida nuevo:

```sh
node scripts/prepare-instrumented-botpress-release.mjs prepare \
  --base-sha 2d792ca40af6a7672e1731605ad7a5276e8ba4d9 \
  --output /private/tmp/studyx-emma-release-review
```

Ese comando prepara fuentes locales instrumentadas; no construye, autentica ni publica. Lucas debe revisar manifest, bundle y destino antes de cualquier publicación autorizada.

## Operación y reconciliación

- Hold: abrir/cerrar con evidencia del cliente o operador autenticado identificado y motivo. No cerrar por substring de una negación ni porque el usuario quiera comprar. Consultar [student-support-holds.md](student-support-holds.md) para SQL auditado; no ejecutar cierres masivos.
- Zelle: comprobante/report_payment sólo registra evidence; queda reserved. GET confirmación no muta. POST requiere token vigente, segundo factor, operador, verificación bancaria y referencia única; pago/evento/encolado de fulfillment/token son atómicos. El alta externa ocurre después, con su idempotencia y conciliación; no comparte esa transacción. Nunca confirmar por screenshot.
- Email Zelle: el payload/destinatario/remitente y token derivado son estables; sólo se guarda hash del bearer. HTTP aceptado por Resend no prueba entrega al buzón. Idempotencia del proveedor dura24h; reintento incierto se corta a23h y requiere revisión ([documentación Resend](https://resend.com/docs/dashboard/emails/idempotency-keys)).
- Telegram submitting vencido o timeout queda uncertain, sin reenvío automático; nunca se interpreta el claim de dedupe como entrega. Revisar proveedor y registro antes de cualquier intervención, para no duplicar avisos. No borrar audit/token para forzar un reintento.
- X-01: detector y reparación en dry-run por defecto; verificar evidencia financiera y operador. La reparación revalida bajo candado, no confía en fotografía anterior. No se ejecutó en producción.
- Pago de link sustituido/tardío: conciliación humana, sin alta duplicada ni cambio del snapshot de regalos.

## Reversión

Pausar procesamiento con el mismo protocolo durable de la publicación y preservar capturas. Revertir backend y artefacto Botpress como pareja aprobada y compatible; comprobar contratos antes de reanudar. Ningún orden por sí solo hace seguras las versiones mixtas. Conservar migraciones aditivas, datos, pagos, evidencia y snapshots; no ejecutar down/drop/reset. Se probaron59casos de Stripe/postventa/drain del código desplegado f9d6183 sobre esquemaN, no todos los escenarios externos.

Zelle sigue apagado, por lo que esta entrega no crea pagos reales Zelle. Si se activa en el futuro y ya existen pagos/claims, NO volver a una versión que sólo lee Stripe sin plan de continuidad del worker/manual. Si hay holds abiertos, no retirar sus gates dejando ventas habilitadas: mantener una revisión compatible o resolver la incidencia operativa antes de la reversión. Nunca eliminar el hold para facilitar rollback.

Guardar SHA anterior y configuración anterior en el gestor de secretos del operador. Reversión de código no revierte cobros ni altas; cualquier evento financiero tardío sigue el ledger y la conciliación. Verificar salud, readiness, cron único, pagos y obligaciones después del cambio.
