# Bloque C · Bandeja entrante de WhatsApp

Base: `457624f`, rama local `codex/emma-continuidad-c`. Sin publicación, despliegue, mensajes o llamadas reales. Sólo PostgreSQL descartable en `127.0.0.1:55432/studyx_pilot_emma_c`; proveedores simulados. No se leyó `.env`.

## Resultado y límite histórico

La demora histórica **no está explicada ni acreditada como corregida**. El handoff identifica recepción/procesamiento desde 10:22:18, reclamo del lote anterior a 10:24:36 y respuesta visible a 10:24:52: 154 segundos totales; 138 hasta el reclamo observado y 16 posteriores. Son diferencias entre hitos del informe, no duraciones internas medidas. Los 3 y 27 intentos no prueban abandono ni cambio de responsable. `OWNER_OR_SCOPE_HELD` era un respaldo genérico.

No están disponibles aquí los registros originales correlacionados del incidente ni una reproducción del mismo estado histórico sobre `46a9ea8`. La base autorizada de implementación y las pruebas son `457624f`. No se atribuye la demora a Meta, llamadas, owner, vencimiento o supersesión por mera coincidencia temporal.

Sí se reproducen y corrigen dos problemas técnicos acotados: pérdida de motivos en la frontera de procesamiento y ausencia de comprobación de la reserva del inbox antes del modelo/entrega. El segundo es una defensa comprobada; no se presenta como causa del incidente histórico.

## Cambios

- La comprobación de propiedad conserva razones diferentes: ruta inexistente, responsable distinto, revisión distinta, alcance denegado y reserva no vigente. Se ejecuta antes de coalescer, reclamar el lote, iniciar el modelo y entregar una decisión confirmada. La comprobación de reserva es sólo para mensajes; los recibos históricos mantienen su ruta independiente.
- `WHATSAPP_NEWER_INBOUND` conserva motivo y clasificación `superseded`. `abandoned` y `not_found` conservan razones de lote; una generación sin commit se identifica como `TURN_NOT_COMMITTED`.
- Se registran etapas de propiedad, coalescencia, reclamo del lote, procesamiento y liquidación, con duración, intento, revisión esperada, captura y lote/decisión cuando están disponibles. Una liquidación rechazada por el fence queda como `WHATSAPP_JOB_SETTLEMENT_STALE`, incluso en la vía de excepción. El esquema acepta sólo los campos definidos; no registra tokens, mensajes, credenciales, teléfonos del participante o errores libres.
- La nueva consulta de reserva usa la función estrecha del líder `studyx_private.whatsapp_inbox_lease_owned(uuid,uuid,uuid,text,text)`. **Requiere integrar primero** `supabase/migrations/20261210010001_whatsapp_inbox_lease_ownership.sql`, creada/aplicada por el líder fuera de este commit. No se concedió SELECT sobre la tabla privada. El control devuelve si la reserva está vigente; no distingue dentro del motivo `WHATSAPP_JOB_LEASE_LOST` entre expiración, token reemplazado o reserva inexistente.

No se cambiaron waits, orden, exclusión por chat/canal, política comercial, posllamada, generación del prompt ni mecanismos de recuperación. La prueba de reserva es una lectura: las transacciones de efectos conservan sus comprobaciones actuales de ruta, lote e idempotencia; la lectura no promete bloquear cambios posteriores.

Un trabajo `held` con `settlement_kind=superseded` es terminal y no pertenece a la cabeza `pending/leased` de la cola. No se marca como procesamiento exitoso del turno viejo. El mensaje ya persistido sigue formando parte de la intervención que lee el próximo turno. No se liberan todos los trabajos ni se reescriben estados históricos.

## Evidencia roja y verde

| Reproducción | Antes | Después |
|---|---|---|
| Motivos de hold, lote abandonado/ausente y mensaje nuevo durante reparación | 3 pruebas nuevas fallidas, 14 existentes aprobadas: motivo ausente; supersesión sin clasificación. El caso de ownership estructurado también verifica la nueva interfaz, no representa una entrada de producción anterior. | Motivos explícitos; supersesión conserva clasificación; no modelo ni entrega cuando falta propiedad. |
| PostgreSQL: vence la reserva mientras coalesce está en curso | Retirando sólo el check nuevo, la prueba falla por resultado `waiting / TURN_NOT_COMMITTED` en vez de `held / WHATSAPP_JOB_LEASE_LOST`; alcanzaba claim/model. | Sin claim/model/entrega del consumidor vencido. Otro consumidor recupera la misma captura con token nuevo; token anterior no puede liquidar y el nuevo sí. |
| Dos consumidores, nuevo inbound, cambio legítimo de owner/revisión/participante y restart | Invariantes existentes, sin motivo suficiente para reconstruir el incidente. | Pruebas PostgreSQL conservan exclusión/orden y reportan la condición exacta comprobada; función accesible con `SET LOCAL ROLE orchestrator_role` sin SELECT privado, token ajeno y scope ajeno rechazados. |
| Nuevo STOP durante generación/reparación, commit o actualización de perfil | Las guardas ya impedían efectos obsoletos; el motivo se perdía al retornar. | Motor real con modelo simulado: cero decisión vieja, llamadas o escrituras de perfil viejas; siguiente captura se procesa en otro lote. |

No se afirma una mejora cuantitativa recepción→respuesta del incidente. Se agregaron duraciones operativas para medir un caso futuro; no se inventan tiempos antes/después con un proveedor simulado.

## Verificación

| Comando / grupo | Resultado |
|---|---|
| `npx vitest run --config vitest.config.mts tests/unit/messaging tests/unit/whatsapp-inbox-drain.test.ts` | 26 archivos, 197 aprobadas, 0 fallidas. |
| `node /private/tmp/run-emma-c-tests.cjs` con los 12 archivos listados abajo | 12 archivos, 173 aprobadas, 0 fallidas (98,24 s). |
| `npm run typecheck` | Aprobado. |
| `npx eslint` sobre los archivos TypeScript modificados, `--max-warnings=0` | Aprobado. |
| `git diff --check` | Aprobado. |

Archivos de integración: `whatsapp-inbox-recovery`, `whatsapp-direct-turn`, `whatsapp-direct-delivery`, `whatsapp-direct-post-turn`, `whatsapp-pilot-isolation`, `inbound-batching`, `whatsapp-direct-drain-e2e`, `whatsapp-inbox-drain-wait`, `whatsapp-stabilization-recovery`, `whatsapp-transient-media-recovery`, `whatsapp-route-roundtrip` y `whatsapp-direct-call-continuation` (todos bajo `tests/integration/`, sufijo `.test.ts`). El runner temporal valida host/puerto/nombre de base y asigna `TEST_DATABASE_URL` y `DATABASE_URL` en memoria sin imprimir credenciales. Las fixtures se preparan con administrador local; la prueba de permisos usa rol runtime.

Las fixtures de `whatsapp-direct-turn`, `whatsapp-direct-delivery` y `whatsapp-direct-post-turn` ahora reclaman un job real y comprueban la captura esperada mediante `claimWhatsAppInboxFixture`. Los replay previos al acuse usan el token realmente vigente. Las pruebas de restart/expiración prueban por separado el reclamo con token nuevo. `whatsapp-pilot-isolation` exige el motivo explícito del puerto booleano compatible.

La revisión propia del diff confirmó que no se modifican sender, contratos compartidos del inbox, migraciones, política comercial ni B. Suite global/build y revisión arquitectónica integrada corresponden al líder. Estas pruebas usan proveedores simulados, no evalúan personalidad con modelo real ni validan el incidente de producción.

## Evidencia pendiente de Lucas / Sigma

Obtener registros del 10/12 entre **13:22:10 y 13:24:58 UTC**, ligados por capture/batch/turn/decision y revisión de ruta: reclamo del inbox y su token/lease (sin publicar el token), dueño/revisión/alcance vigentes en cada rechazo, ingreso del nuevo mensaje, inicio/fin de generación y reparación, resultado del claim del lote, commit/rechazo y liquidación/reclamo posterior. Hace falta contrastarlos con snapshots de los jobs con 3/27 intentos y `inbound_batches` (estado, claim vigente, recuperación y última razón). Sin esas fronteras no se elige responsablemente una modificación de temporizadores o liberación de jobs.

Reversión: revertir este bloque junto con sus fixtures si se retira el fence. La función SQL del líder es read-only y puede permanecer sin uso; no borrar jobs ni recibos para revertir. No se alteraron datos externos.

## Extensión tras revisión arquitectónica: vencimiento después del commit

Se añadió `recovers a durable decision after lease expiry before delivery with one generation and one send` en `whatsapp-direct-turn.test.ts`. Usa captura firmada, claim persistido, motor, commit y sender reales contra PostgreSQL descartable; únicamente el proveedor/modelo externo está simulado. En la frontera existente de propiedad previa a entrega, la prueba detecta la decisión real ya persistida y vence la reserva del inbox antes de efectuar la lectura original de propiedad.

Evidencia roja: retirando temporalmente sólo el check de lease, el consumidor vencido entrega y retorna `done`; falla la expectativa `held / WHATSAPP_JOB_LEASE_LOST` (1 fallida, 14 omitidas por filtro). Restaurado el runtime sin otro cambio, la prueba pasa: decisión durable única, una generación, cero envíos del token viejo; el consumidor reiniciado obtiene otra reserva de la misma captura y el mismo `decisionId`, retoma sin generar y entrega una vez. El token viejo no puede liquidar ni entregar tras el nuevo claim; repetir el procesamiento vigente no agrega envíos. Se comprueba una sola fila del ledger de intentos físicos y la liquidación final del consumidor vigente.

Verificación adicional: `node /private/tmp/run-emma-c-tests.cjs tests/integration/whatsapp-direct-turn.test.ts tests/integration/whatsapp-inbox-recovery.test.ts`: **24/24 aprobadas**, 2 archivos, 0 fallidas (4,58 s). `npm run typecheck`, ESLint del archivo modificado con `--max-warnings=0` y `git diff --check`: aprobados. Esta extensión sólo modifica prueba e informe; no cambia runtime, migración, pruebas del líder ni el estado de la causa histórica.
