# Matriz actualizada: 57 hallazgos

Estado de rama; ninguna fila implica despliegue ni verificación de producción. La aceptación final depende de [verificacion.md](verificacion.md). PV significa verificación de producción pendiente. P3 conserva el alcance separado de los paquetes 1–2.

| ID | Hallazgo | Paquete | Estado en código | Evidencia y límite |
|---|---|---|---|---|
| C-01 | Scope JSON roto → cuarentena permanente | 1–2 | Implementado; PV pendiente | 3f00935; pilot-effects-config-invalid y recuperación auditada. Scope roto conserva efectos pagos pendientes; operación real pendiente. |
| C-02 | Claim O(historia) | 1–2 | Implementado; PV pendiente | 80003 corregida +80005; fences de pending/leased denegados conservan public_capture y leases autorizados; pilot-quarantine-bounded rojo→verde. Preparación concurrente ejecutada dos veces e índice inválido simulado reconstruido; backfill y rendimiento real pendientes. |
| C-03 | Sin alerting | 1–2 | Parcial | ops-alerts y dedupe existentes. Requiere Telegram, monitor externo y log drain; cron/DB caídos siguen sin alertar desde el mismo servicio. |
| C-04 | Migraciones 14-dic / gate de esquema | 1–2 | Implementado; PV pendiente | required-schema y ops-readiness; nuevas tablas/columnas y marcadores acumulativos. Falta comprobar el esquema remoto antes de publicar. |
| C-05 | Vence puente sandbox→live | 3 | Parcial | Puente sandbox/live y anticipación de vencimiento pendientes. No ampliar ni reactivar el puente por esta entrega. |
| C-06 | Pago fuera de ventana 24 h | 1–2 | Parcial | post-sale-recovery; needs_template visible. Requiere plantilla Meta aprobada o envío humano fuera de ventana. |
| C-07 | Postventa `ambiguous` para siempre | 1–2 | Implementado; PV pendiente | post_sale_reconcile_ambiguous y tests post-sale-recovery. Needs_review exige operador; depende del cron de recuperación. |
| C-08 | Envío incierto pierde la respuesta siguiente | 1–2 | Parcial | whatsapp-uncertain-timeout; espera acotada y held terminal. Respuesta original incierta no se reenvía automáticamente. |
| C-09 | `dead`/`held` invisibles | 1–2 | Parcial | whatsapp-drain-failures y ops_obligations. Vista unanswered y re-drive de transitorios quedan para paquete 3. |
| C-10 | Usuarios BSUID/username en cuarentena | 3 | Pendiente | BSUID/username no implementados; no ampliar identidades o líneas en esta entrega. |
| C-11 | Diagnóstico sin SQL a mano | 1–2 | Parcial | Consulta diagnóstica ejecutada completa en READ ONLY local (0 capturas/0 intentos sintéticos); faltan decisiones/recibos y re-drive. |
| C-12 | Una persona despliega | 3 | Pendiente | Handoff y responsables preparados; permisos y guardia dependen de Lucas/organización. |
| C-13 | Doble despliegue | Externo | Verificación externa | API Vercel personal consultada sólo lectura: proyectos StudyX y7602 tienen despliegues READY/production previos; la API disponible no mostró Git/crons ni comparación de DB. Lucas debe descartar cron duplicado sobre la misma base. |
| C-14 | Llamada Xendra ambigua congela el chat | 1–2 | Parcial | 21bc92b; lookup explícito y razón NO_EVENTS_IN_WINDOW. Ausencia de eventos no prueba ausencia de llamada; contrato Xendra/correlación tardía pendientes. |
| C-15 | Mutex por número | 3 | Pendiente | Mutex por contacto antes de segunda línea; fuera de paquete 1-2. |
| C-16 | Config dispersa | 1–2 | Parcial | Validación del scope existe; configuración global y booleanos siguen dispersos. |
| C-17 | `DB_POOL_MAX=1` | 3 | Pendiente | Pool sin cambios; medir después de C-02 en entorno real. |
| C-18 | Drain por cada webhook de estado | 1–2 | Implementado; PV pendiente | whatsapp-inbox-wakeup; estados despiertan drain corto y acotado para recuperar efectos. No es single-flight. |
| C-19 | Índice `direct_batch_id` | 1–2 | Implementado; PV pendiente | 20261216080004; índice parcial direct_batch_id creado concurrentemente y verificado válido/listo. |
| C-20 | Ítem malformado tumba el POST | 1–2 | Implementado; PV pendiente | whatsapp-webhook; ítem inválido no derriba lote completo. Persisten diagnóstico y validación del envelope. |
| C-21 | Seguimiento post-llamada solo en `after()` | 1–2 | Implementado; PV pendiente | call-store; next_at durable y recuperación por cron. Skip puede reprocesarse hasta 24 h. |
| C-22 | Venta no llega a Sheets | 1–2 | Implementado; PV pendiente | 55c9258 +2d792ca; sweep por pago con backoff/rotación y casts seguros ante claves legacy malformadas (rojo→verde). Las filas inválidas conservan identidad/evidencia y no llegan al proveedor. Ventana 48 h; no repara históricos más antiguos. |
| C-23 | Refunds/disputas ignorados | 3 | Pendiente | Refunds/disputas pendientes. Requiere alcance financiero de paquete 3 antes de aceptación live integral. |
| C-24 | Mantenimiento post-turno atado a `post_turn` | 3 | Pendiente | Mantenimiento post-turno pendiente, paquete 3. |
| C-25 | Seguimientos varados / tope 2/min | 3 | Pendiente | Revisiones antiguas/capacidad de seguimientos pendientes, paquete 3. |
| C-26 | PII en logs | 3 | Pendiente | Sin redactor central de PII; permanece hallazgo. El simulador bloquea fixtures reales/desconocidos para modelo y mantiene juez deshabilitado; eso no sustituye anonimización ni redactor de logs. |
| C-27 | `/retell/tools` y `/api/*` con secreto estático | 3 | Pendiente | HMAC/timestamp y rotación para herramientas/API pendientes, paquete 3. |
| C-28 | Funciones dios | 3 | Pendiente | Funciones extensas preservadas; refactor separado con caracterización. |
| C-29 | Doble arquitectura | 3 | Pendiente | No se retira arquitectura/ruta heredada durante esta consolidación. |
| C-30 | Sin retención | 3 | Pendiente | Política de retención histórica pendiente; índices no la sustituyen. |
| C-31 | Errores tragados en contexto | 3 | Pendiente | Errores silenciados de contexto siguen pendientes fuera de cambios puntuales. |
| C-32 | CI/lint rojo | 1–2 | Parcial | Lint completo0 y TypeScript raíz/Botpress0 en candidata; CI obligatorio/main no fue configurado. |
| C-33 | Deploy big-bang, sin N-1 | 1–2 | Parcial | Migraciones desde cero y upgrade locales; código desplegado f9d6183 contra esquema N: 59/59 tests (3 archivos). No certifica clientes/backend mixtos: requiere pausa durable coordinada para Botpress229. |
| C-34 | Crons sin heartbeat | 1–2 | Parcial | Heartbeat de recovery y ops existente; cobertura de todos los crons y monitor externo pendientes. |
| C-35 | Docs de entrada | 3 | Pendiente | Runbook nuevo de entrega; README general pendiente. |
| C-36 | Tipado débil DB | 3 | Pendiente | Tipado DB global pendiente; se mantienen checks TypeScript de ambos proyectos. |
| C-37 | Backups/PITR | Externo | Verificación externa | Backups/PITR requieren verificación del panel Supabase por operador. |
| C-38 | Proliferación de ramas | 3 | Parcial | Una rama consolidada de entrega; worktrees y ramas previas conservados como recuperación, sin eliminaciones. |
| C-39 | Tests atados a fecha/orden | 3 | Parcial | fc3bf22: reloj determinista en system-job-time-semantics, rojo16/17→17/17; fallo idéntico en f9d6183/d3078f9. Se documentó contaminación por fixtures con trabajo válido pendiente y LIMIT global; la suite regular exige clúster nuevo, no se certifica reentrancia. Sin limpieza general de fechas/orden. |
| C-40 | Código muerto | 3 | Pendiente | Código muerto sin limpieza general, paquete 3. |
| C-41 | Duplicación de autenticación de crons | 3 | Pendiente | Auth de cron duplicada sin refactor global, paquete 3. |
| C-42 | Harness PostgreSQL local | 1–2 | Parcial | UTF-8 explícito, puertos normalizados y0cadac9 rechaza rutas existentes/symlinks sin borrar; sentinel y running verificados; bootstrap histórico de roles exige cluster nuevo para fresh DB. |
| C-43 | `TURN_NOT_COMMITTED` sin contador | 3 | Pendiente | TURN_NOT_COMMITTED sin contador sigue pendiente, paquete 3. |
| C-44 | Salientes no entregados en el historial | 3 | Pendiente | Diferencia de generado/enviado/entregado en todo historial sigue pendiente, paquete 3. |
| C-45 | Sin rate limit por contacto | 3 | Pendiente | Rate limit por contacto pendiente, paquete 3. |
| C-46 | Orden del prompt/caché | 3 | Pendiente | Optimización de orden/caché del prompt pendiente, paquete 3. |
| X-01 | Webhook cortado deja pago cobrado sin alta | 1–2 | Implementado; PV pendiente | 4b7973d + a5421e3/a1dc8d2: reparación transaccional y relectura bajo candado; interleaving rojo→verde, 8/8 integración. No se reparó ningún pago real. |
| X-02 | Contraseña inicial al LLM | 1–2 | Parcial | Redacción de secretos en lectores existentes; requiere rotar contraseña y revisar memoria/audit históricos. No se limpió producción. |
| X-03 | Cierre de job pierde cierre del ledger | 3 | Pendiente | Settlement de system jobs pendiente; bloquea activar lanes. |
| X-04 | `contacts.phone` UNIQUE global | 3 | Pendiente | contacts.phone global pendiente; bloquea segunda línea. |
| X-05 | Starvation de system jobs | 3 | Pendiente | Equidad de system jobs pendiente; no activar lanes. |
| X-06 | Varias sesiones Stripe por referencia | 3 | Pendiente | Múltiples sesiones/cobros por referencia pendientes; no declarar solucionado por la reparación X-01. |
| X-08 | Lease genérico de llamada re-POSTea | 3 | Pendiente | Lease de dispatch genérico pendiente; C-14 se limita al camino directo. |
| X-12 | Cadencias/presupuestos de backlog | 3 | Pendiente | Cadencias y presupuesto del backlog pendientes de medición. |
| X-13 | Worker viejo de Sheets pisa versión nueva | 3 | Pendiente | Worker antiguo de Sheets puede pisar versión nueva; barrido C-22 no sustituye fencing de versión. |
| X-14 | Gates de calidad / tests débiles | 1–2 | Parcial | Pruebas nuevas de carreras financieras, rollback y soporte; falta aceptación de proceso muerto global y comportamiento real del modelo. |
| G6 | Caída del LLM: sin re-respuesta ni circuit breaker | 3 | Pendiente | Circuit breaker/re-respuesta del LLM pendiente, paquete 3. |


## Evidencia ejecutable principal

Los resultados globales constan en resultados.json. Esta selección permite revisar los cambios de paquetes 1–2 y los límites explícitos sin confundir existencia de una prueba con ejecución en producción.

| Alcance | Código / esquema | Prueba |
|---|---|---|
| C-01 | postgres-whatsapp-pilot-policy y efectos80001 | [pilot-effects-config-invalid](../../../tests/integration/pilot-effects-config-invalid.test.ts) |
| C-02/C-19 | [80005](../../../supabase/migrations/20261216080005_fence_denied_pilot_backlog.sql),80004 y preflight concurrente | [claim-scan](../../../tests/integration/whatsapp-claim-scan.test.ts),[quarantine](../../../tests/integration/pilot-quarantine-bounded.test.ts) |
| C-04 | [required-schema](../../../src/features/observability/domain/required-schema.ts) | [ops-readiness](../../../tests/integration/ops-readiness.test.ts) |
| C-06/C-07 | post-sale/service y020001 | [post-sale-recovery](../../../tests/integration/post-sale-recovery.test.ts) |
| C-14 | [Xendra provider](../../../src/features/calls/adapters/xendra-voice.provider.ts) | Pruebas proveedor/ambigüedad de la suite; contrato externo pendiente |
| C-21 | post_call_followup_next_at durable | [HTTP after](../../../tests/integration/post-call-http-after.test.ts) |
| C-22 | sweep y080002 | [payment-projection-sweep](../../../tests/integration/payment-projection-sweep.test.ts),[claves legacy](../../../tests/integration/projection-legacy-malformed-key.test.ts) |
| X-01 | [repair-stuck](../../../src/features/payments/application/repair-stuck-creating-checkout.ts) | [interleaving/rollback](../../../tests/integration/repair-stuck-creating-checkout.test.ts) |
| X-02 | [redactor](../../../src/lib/security/redact-model-secrets.ts) | [model-secret-redaction](../../../tests/integration/model-secret-redaction.test.ts) |
| Contacto/pagos | [intake canónico](../../../src/lib/repositories/contact-intake.repository.ts) y110001 | [autoridad](../../../tests/integration/payment-identity-authority.test.ts),[todos los links](../../../tests/integration/payment-contact-all-links.test.ts) |
| Alumno con incidencia | [hold persistente](../../../src/lib/repositories/contact-support-hold.repository.ts) | [support-hold](../../../tests/integration/support-hold.test.ts), cruces Zelle en manual-payment |
| Zelle/Stripe/bonificados | [confirmación](../../../src/features/payments/application/confirm-zelle-payment.ts) y90001–3 | [manual-payment](../../../tests/integration/zelle-manual-payment.test.ts),[conversación directa](../../../tests/integration/zelle-conversation-direct.test.ts) |
