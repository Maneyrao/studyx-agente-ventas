# Emma · bloque B · continuidad posllamada

Candidato local sobre `457624f`, rama `codex/emma-continuidad-b`. Alcance: ruta Retell, webhook, dominio/aplicación/puerto de seguimiento y adaptador PostgreSQL; pruebas y fixture HTTP. Sin cambios en política comercial A, cola inbound C, sender compartido, prompts canónicos/generados, versiones, migraciones, configuración ni despliegues. Prompt conservado: `studyx-agent-a-canonical-v132`. La revisión integrada y arquitectónica final corresponde al líder antes de promover este candidato.

## Evidencia y cambio mínimo

| Problema | Antes reproducido | Después | Riesgo / criterio / responsable |
|---|---|---|---|
| Análisis recibido confundido con efecto comercial verificado | `analysisReady` exigía resultado no nulo; el dominio interpretaba `completed + result=null` como ausencia de análisis e incluso corte | Disponibilidad depende de `analysis_status`. Resultado informado se conserva separado del resultado validado. Una venta informada sin prueba produce `payment_pending`; un link/cita informado sin recibo permanece neutral. Nunca acredita pago | Pruebas negativas emparejadas para link/cita, pago y DNC. Backend B |
| Estado financiero cambia mientras Emma compone o antes de contactar proveedor | Dos pruebas unitarias enviaban texto elaborado con un pago anterior | Snapshot financiero junto al primer borrador durable; releer pago, DNC/opt-out, actividad y pertenencia después de composición y desde `beforeSend`. Snapshot distinto: `PAYMENT_STATE_CHANGED`; legado sin snapshot: `NARRATIVE_PAYMENT_STATE_UNKNOWN`, sin nuevo identificador ni mensaje | Texto desactualizado se omite; no se regenera automáticamente. Aceptación ya registrada permite recuperar marcador. Backend B |
| Inbound/nueva llamada normales no invalidaban snapshot | Consulta/revalidación sólo aplicaban esos filtros a llamadas recuperadas por Retell | Ambos filtros se aplican también a llamadas normales. El origen de la misma llamada se excluye del inbound nuevo normal; se conserva la regla previa para recuperadas. Pertenencia/canal se releen | Cero envío si llega inbound, otra llamada, DNC, opt-out o se pierde pertenencia durante composición/frontera física. Backend B; sender conserva su fence de owner/revision |
| Vía inmediata sin fronteras suficientes | Cero candidatos no explicaba exclusión; no permitía situar los 128 s históricos | Logs correlacionados por llamada/ID y tipo de evento, con un trace de invocación compartido desde proyección hasta el procesamiento: recepción validada, proyección, programación, entrada real `after()`, candidatos, exclusión, composición, borrador, petición outbound, frontera física, resultado y marcador | Sólo IDs técnicos, estados, contadores y códigos técnicos. Reasons/errores libres se normalizan; prueba con correo y secreto sintéticos. Backend B |
| Atribución de retraso histórico | Análisis a +393 ms; intento a +128,225 s, sin logs de todas las fronteras | La reproducción local demuestra vía inmediata operativa; no demuestra por qué se demoró aquel evento | Causa histórica ABIERTA. Lucas/Sigma: registros 13:39:35–13:42:00 UTC del 10/12; no se atribuye al temporizador, Retell, Xendra, Meta ni `after()` |

El respaldo de **125.000 ms** y su gracia de consulta de 120 s permanecen iguales. Las vías comparten `post-call:<call_id>`, primer borrador durable, outbox y reservas existentes. No se creó otra cola. Los recibos de pago/link/cita siguen siendo las autoridades operativas. DNC prevalece incluso con pago confirmado.

La extracción de la implementación HTTP a `src/app/retell/eventos/handler.ts` permite usar exactamente el mismo handler con Next real y dependencias locales controladas. La ruta productiva sigue exportando únicamente `POST`, `runtime` y `maxDuration`, usando las dependencias productivas por defecto; no existe selector de prueba por HTTP o configuración productiva.

## Red → green

- Unitarias nuevas iniciales, antes del arreglo: **4 fallidas, 92 aprobadas** en los dos archivos afectados. Fallos: análisis recibido con resultado limpiado, dominio que lo confundía con corte y pago cambiado en composición/frontera física. Después: green.
- Adaptador PostgreSQL **original de HEAD**, repuesto temporalmente y restaurado en `finally`: **4 fallidas, 2 omitidas por selección**. Inbound y nueva llamada devolvían candidato indebidamente; pérdida de pertenencia permitía llegar al transporte simulado en ambas fronteras. Adaptador corregido: las cuatro pasan.
- La revisión detectó que usar indiscriminadamente el resultado informado podía restaurar una cita/link sin recibo. Se corrigió antes del candidato: ambos negativos y sus positivos con resultado validado pasan.
- Evidencia local sin versionar: `.local-evidence/block-b-state-red.log`, `block-b-existing.log`, `block-b-final-integration.log`, `block-b-races-final.log`, `block-b-recovery-final.log`, `block-b-http-final.log`, `block-b-http-measurements.json` y `block-b-next.log`. Los logs de fixtures contienen únicamente identidades sintéticas y se mantienen fuera del reporte/commit.

## HTTP real y tiempos

La prueba levanta **Next por HTTP en loopback** y ejecuta su `after()` real; no lo mockea ni llama manualmente a su callback. El proceso HTTP conecta como **`orchestrator_role`**, comprobado mediante `current_user`. Fixtures administrativas y runtime deben apuntar a la misma base PostgreSQL descartable local; se rechazan URLs remotas. El servidor recibe sólo variables sintéticas y la conexión local, sin cargar archivos `.env`.

Compositor y proveedor están simulados. Los eventos sí atraviesan autenticación Xendra/directa, correlación, persistencia/proyección, consulta SQL, composición, outbox, lease, hook físico y marcador reales. Se solicita una separación de 393 ms entre cierre y análisis; el scheduler y HTTP introducen una separación de recepción observable algo mayor. No se presenta esa separación como reloj exacto de producción.

Medición de la corrida HTTP documentada, milisegundos desde proyección del cierre:

| Frontera | Xendra | Retell directo |
|---|---:|---:|
| Proyección de análisis | 406 | 411 |
| Entrada `after()` inmediata | 406 | 412 |
| Inicio de composición | 419 | 425 |
| Borrador persistido | 443 | 444 |
| Frontera física, con lease obtenido | 455 | 457 |
| Aceptación simulada registrada | 456 | 458 |
| Marcador final | 459 | 462 |

Desde la solicitud HTTP inicial de cierre hasta aceptación y marcador observados por el test: **504 ms Xendra / 474 ms directo**. Desde análisis proyectado hasta frontera física: **49 / 46 ms**. Esto ocurre **antes de liberar el reloj de respaldo**. Luego el control de la fixture avanza sólo las llamadas de respaldo de esa prueba a t=125 s: cero entregas adicionales y exclusión `ALREADY_COMPLETED`.

El control sustituye exclusivamente la espera de respaldo por una barrera explícita y avanza la edad en PostgreSQL; preserva el `after()` real y la consulta con gracia. No mide 125 segundos reales de retención ni prueba las garantías de alojamiento de Vercel. Aceptación simulada no es entrega al teléfono; la instrumentación lo registra como `receipt_is_phone_delivery=false`.

## Cobertura y verificaciones

Comandos ejecutados desde el worktree, con las conexiones locales pasadas en entorno sin imprimir credenciales. PostgreSQL, sockets y el IPC de `tsx` requirieron permiso de sandbox; no se accedió a sistemas externos.

| Comando / selección | Resultado |
|---|---|
| `npm run test:unit` con IPC local habilitado | **6.066 aprobadas**, 27 omitidas, 7 pendientes; 336 archivos aprobados, 2 omitidos |
| Misma suite sin habilitar IPC | 6.059 aprobadas y 1 `EPERM` del pipe `tsx` en la corrida anterior a las últimas 6 pruebas; error ambiental resuelto al habilitar IPC |
| `npm run test:unit -- tests/unit/calls/post-call-followup.test.ts tests/unit/calls/retell-webhook.test.ts tests/unit/calls/retell-event-route.test.ts` | **114/114** |
| `npm run test:integration -- tests/integration/{post-call-followup,post-call-http-after,post-call-state-races,post-call-managed-recovery,retell-call-lifecycle,retell-managed-egress,post-call-botpress-egress}.test.ts` | **67/67**, antes de ampliar ocho carreras y un crash adicionales |
| `npm run test:integration -- tests/integration/post-call-state-races.test.ts` tras ampliación | **14/14**, sustituye los 6 casos de ese archivo en la corrida anterior |
| `npm run test:integration -- tests/integration/post-call-managed-recovery.test.ts tests/integration/whatsapp-direct-delivery.test.ts -t 'post-call Meta managed|child death'` | **5 aprobadas**, 30 omitidas por selección; incluye muerte real de hijo con reserva persistida |
| `npm run test:integration -- tests/integration/post-call-http-after.test.ts` final | **8/8** |
| `npm run typecheck` | Aprobado |
| ESLint explícito de los archivos afectados y fixture | Aprobado |
| `git diff --check` | Aprobado |

Casos cubiertos explícitamente:

- HTTP: Xendra y firma directa, cierre seguido de análisis, orden inverso, simultáneos, duplicados, análisis ausente/tardío, falla de compositor recuperada por respaldo y venta informada sin prueba comercial. Una sola entrega aceptada por llamada.
- PostgreSQL: inbound, nueva llamada, DNC y opt-out en composición **y** antes del envío físico; pago y pertenencia en ambas fronteras; nuevo barrido no envía el borrador financiero viejo.
- Meta managed: falla antes de reserva recuperable; aceptación sin marcador recuperada sin regenerar/repetir; resultado incierto retenido con `LOGICAL_SEND_UNCERTAIN`, sin liberar owner ni reenviar; owner cambiado durante composición bloquea el seguimiento con su snapshot original.
- Recuperación existente: carrera de dos compositores, snapshot factual/narrativa durable, crash de marcador, ciclo Retell, egreso administrado/Botpress y muerte real de proceso hijo en la barrera de envío.

Límites y pendientes explícitos:

- No se enviaron WhatsApps ni llamadas reales, no se consultó modelo comercial real y no se evaluó personalidad; los stubs no prueban la calidad de la redacción. Tampoco hay evidencia nueva de entrega al teléfono.
- No se cambiaron ni probaron aquí Stripe externo, webhook Sigma, alta Central, catálogo completo o todas las automatizaciones de silencio/citas. La convivencia y evaluación conversacional completa pertenecen a la integración del líder.
- No se reproduce una caída del host de Vercel mientras mantiene `after()` en memoria. La recuperación se apoya en lifecycle/outbox/receipts durables existentes; la prueba de proceso hijo cubre el fence compartido del sender, separada de la fixture HTTP.
- Se preservó el sender compartido: el sender Meta administrado retiene correctamente lo incierto. No se extrapola esa prueba al sender legado sin ownership.
- Un borrador antiguo sin snapshot financiero o cuyo snapshot cambió se omite conservadoramente. Permanece auditable y con la misma clave; no hay una regeneración automática adicional ni se inventa un marcador de envío. Podrá requerir resolución posterior si se desea reanudarlo.
- El incidente histórico de 128 s, el cobro externo no conciliado y la detección de buzón de Xendra continúan como investigaciones separadas.

Para revertir el candidato, revertir sus commits de código/pruebas. No borrar filas, recibos, reservas ni memorias. El snapshot JSON agregado es compatible hacia atrás y no necesita migración.
