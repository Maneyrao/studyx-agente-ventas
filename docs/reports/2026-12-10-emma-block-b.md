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
- Un borrador antiguo sin snapshot financiero/de agenda o cuyo snapshot cambió se deriva a revisión durable, fuera del barrido ordinario. Permanece auditable y con la misma clave; no hay regeneración automática ni marcador de envío inventado. Aceptación real y DNC pendiente siguen siendo excepciones recuperables. Reanudar una omisión requiere resolver esa revisión explícitamente.
- El incidente histórico de 128 s, el cobro externo no conciliado y la detección de buzón de Xendra continúan como investigaciones separadas.

Para revertir el candidato, revertir sus commits de código/pruebas. No borrar filas, recibos, reservas ni memorias. El snapshot JSON agregado es compatible hacia atrás y no necesita migración.


## Addendum de revisión arquitectónica · mismo bloque B

La revisión encontró cuatro causas adicionales demostradas. Se corrigieron sobre `132bc91`, sin tocar sender, inbound C, contratos comerciales, migraciones ni provenance. Este apartado reemplaza la limitación anterior de omitir un borrador en cada barrido sin liquidar su elegibilidad.

| Hallazgo | Red comprobado | Corrección y evidencia green |
|---|---|---|
| 51 borradores antiguos frente a `ORDER BY ... LIMIT 50` impedían recuperar la llamada siguiente | Una prueba falla: la segunda pasada vuelve a examinar los mismos 50 y nunca alcanza al nuevo | `post_call_followup_disposition_v1` conserva `call_id`, SHA-256 del borrador, motivo, trace y fecha, con `state=review_required`. Se persiste bajo lock de llamada tras revalidar aceptación y el snapshot que motivó la omisión. Las revisiones quedan fuera del scan; segunda pasada alcanza la llamada nueva y tercera no reenvía. Ninguna de las 51 omisiones produce marcador |
| Cita válida de la misma llamada llegaba durante composición/frontera física | Dos fallos sobre el candidato original: tools reales `agendar_seguimiento` confirmado y `registrar_resultado` responden OK, pero sale el texto anterior | El primer borrador conserva la huella del recibo de agenda; consulta/revalidación la compara en ambas fronteras. Cambiarlo produce `FOLLOWUP_SCHEDULE_CHANGED` y revisión durable. Se conserva la cita `planned` sin salida adicional. Huella con epoch de `scheduled_at`, canal, estado y revisión: igual entre dos sesiones con zonas distintas y tras mantenimiento de `updated_at`; distinta al cambiar instante/revisión/estado |
| Captura Meta durable aún sin ingesta podía competir con el seguimiento | Dos fallos con transporte administrado: una captura nueva real durante composición o antes de envío, cero mensajes canónicos con ese texto, pero un envío físico | Lectura de inbox vinculada por workspace/WABA/receptor/identidad canónica/thread/conversación. No interpreta el contenido. Status, duplicados, histórico demostrado, otra persona/WABA/receptor/workspace y el ID exacto del origen de la llamada no cancelan. La apertura de ventana de las fixtures ahora antecede al cierre; no se disfraza de ventana un mensaje nuevo |
| Aceptación sin marcador + permiso revocado retenía el primer lugar del scan con `CONTACT_BLOCKED` | Una prueba con límite 1 falla antes del cambio: ni recupera marcador ni deja avanzar a la siguiente llamada | Conciliación de recibo bajo lock, después de DNC y antes del bloqueo/composición. Exige aceptación exacta por clave de llamada/contacto/conversación. Sólo sintetiza evento/mensaje/audit de sistema, `followup=null`; cero compositor/sender y cero decisiones de agente. No modifica el permiso revocado. Siguiente pasada procesa la nueva llamada, tercera no duplica. DNC concurrente conserva prioridad |

La disposición es de **revisión de texto**, no una afirmación de que el transporte falló. No borra ni libera outbox, send intents o tokens inciertos. Se probaron aceptación antes y después de persistir la revisión, aceptación con captura posterior, y recuperación del marcador sin reenvío. Lo incierto sin aceptación no se concilia ni produce marcador y conserva su fence; una aceptación posterior vuelve a habilitar la conciliación. DNC pendiente atraviesa tanto la exclusión de revisión como el filtro de conversación retomada/capturada.

Los timestamps de mensajes Meta tienen resolución de segundos: representan `[t,t+1s)`. Si `t>C`, se conoce que es posterior al cierre. Si `t+1s<=C`, es histórico. Cuando el intervalo incluye el cierre y la recepción durable ocurrió después, se bloquea conservadoramente con `INBOUND_ORDER_AMBIGUOUS`, sin afirmar un orden que no se conoce. Se prueban cierres `.000`, `.500`, `.999`, el segundo siguiente y el límite histórico exacto. La comparación exige recepción posterior y excluye el origen por su ID real; no fabrica milisegundos ni usa palabras comerciales.

Evidencia local adicional: `block-b-backlog-red.log` (1 fallo), `block-b-appointment-red.log` (2 fallos contra `132bc91`), `block-b-raw-red.log` (2 fallos), `block-b-blocked-accepted-red.log` (1 fallo), `block-b-review-final.log`, `block-b-accepted-green.log` y `block-b-addendum-final-integration.log`.

Verificaciones del addendum:

- Regresión final de siete archivos de integración (incluye HTTP Next/`after()` real y rol de aplicación): **101/101 aprobadas**. Comando: la selección amplia indicada arriba, con las conexiones locales separadas de fixtures/runtime.
- Primera ampliación PostgreSQL: **41/41**; después de la conciliación accepted/revoked y DNC concurrente: **67/67** en los tres archivos de seguimiento, carreras y recuperación administrada.
- Regresión amplia inicial: 98 aprobadas y una fixture de ventana incorrecta. Esa fixture capturaba un mensaje actual tras una llamada ya envejecida y ahora se omite correctamente. Se corrigió su timestamp para representar su propósito de ventana histórica. En corridas repetidas apareció además contaminación del cron por más de 50 filas bloqueadas/canceladas retenidas de otras pruebas; esa fixture acota ahora la selección SQL a su propia llamada, conservando almacenamiento/cron/transportes reales. El comportamiento `ORDER BY ... LIMIT 50` se prueba separadamente con 51 borradores sobre la consulta real, sin cambiar su límite ni filtrar antes de aplicarlo. No se presenta esa contaminación histórica de otras causas de omisión como resuelta por este bloque.
- Suite unitaria global tras el primer commit: **6.065 aprobadas y 1 fallida de provenance** (`CODE_CHANGED_SINCE_RELEASE_BASE`), porque el pin de release permanece en la base anterior. El líder retiene y debe actualizar esa procedencia en la integración final; no se cambió ni se omitió el test para presentarlo aprobado.
- Unitarias de llamadas después del addendum: **485/485**, 32 archivos.
- Typecheck y ESLint de los archivos afectados: aprobados. Revisión final del diff y comprobación de espacios completadas antes del commit adicional.

No se ejecutaron efectos externos ni se identificó la causa del retraso histórico de 128 segundos. La revisión arquitectónica integrada final y los globales con el pin correcto corresponden al líder.
