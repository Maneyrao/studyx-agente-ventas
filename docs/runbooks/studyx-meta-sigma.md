# StudyX Meta directo — operación en Sigma

Esta guía acompaña la rama de estabilización del 4375. Los SHAs integrados y resultados finales pertenecen a `docs/reports/studyx-meta-parity.md` y al informe final del coordinador. No acredita un despliegue. Se conservan brain 219 y prompt 130. Lucas integra y publica en Sigma; esta ejecución no cambia webhooks, suscripciones, credenciales, pagos, matrículas ni conversaciones reales.

## Preparación del despliegue

1. Comparar el SHA con la entrega, ejecutar instalación, tipos, lint y build con las fuentes compartidas de `botpress-agent` presentes. No borrar esa carpeta. Ejecutar el staging de materiales que forma parte del prebuild.
2. Consultar el registro real de migraciones. Aplicar **sólo las nuevas que falten**, mediante el mecanismo habitual de Sigma y en orden. No repetir la migración inicial, no ejecutar los scripts `scripts/sql/meta-test-*` en producción. Los cambios del bloque H no necesitan una migración de producto.
3. Verificar el rol y sus permisos vigentes. La ruta HTTP no debe concederse privilegios; propietario y revisión los decide la fila acotada por workspace, WABA y phone_number_id. El chequeo `application_database_role` es advertencia: un rol privilegiado existente no se presenta como fallo de disponibilidad si conserva los permisos reales del ejecutor.
4. Mantener la URL receptora y la suscripción vigentes del 4375 y la del 7602. No reemplazar el selector público existente por un piloto exclusivo para probar estos cambios. Telegram y Botpress mantienen sus caminos y sólo las rutas registradas eligen el emisor.

## Configuración efectiva sin valores privados

Ejecutar en el proceso del entorno objetivo, sin copiar su entorno a un chat:

```sh
node --import tsx scripts/inspect-whatsapp-configuration.mts
```

El comando imprime función, presencia, coherencia y código del bloqueo. No carga `.env`, no imprime valores, no contacta proveedores. Inspeccionar también `GET /api/ready/whatsapp` con `Authorization: Bearer <CRON_SECRET>` mediante el cliente autorizado del operador; no poner el secreto literal en historiales compartidos. Devuelve 200 si la configuración y los permisos/ruta/migraciones requeridos están disponibles, 503 si falta alguno y 401 sin autorización. La respuesta identifica dueño/revisión y capacidades opcionales con códigos. No prueba que un token remoto tenga saldo o permisos en Meta: eso requiere una prueba autorizada aparte.

`/api/health` sigue siendo vida básica, sin dependencias. `/api/ready` conserva disponibilidad de la aplicación y no expone errores internos. `/api/diagnostics` autenticado conserva la observación general; no usarlo para afirmar que un canal directo tiene configuración válida.

| Función | Comprobación |
|---|---|
| Captura y respuesta | `STUDYX_WHATSAPP_CAPTURE_ENABLED`, `STUDYX_WHATSAPP_DIRECT_ENABLED`, secretos de app/verificación/token, WABA y número exactos, workspace activo y selector existente coherente |
| Modelo | `AGENT_A_BRAIN_V1_ENABLED=true`, sombra apagada, `AGENT_A_PLANNERLESS_V2=true`, modelo versionado `deepseek-v4-flash`, asesor Emma; sin planificador legado |
| Audio | Orden explícito de `AUDIO_TRANSCRIPTION_PRIMARY_PROVIDER` y `AUDIO_TRANSCRIPTION_FALLBACK_PROVIDER`, claves de los proveedores seleccionados y modelos efectivos. No inferir cadena desde una clave presente |
| Imagen | Configuración Gemini vigente; una imagen ilegible no concede consentimiento ni permisos comerciales |
| Materiales | `STUDYX_PUBLIC_ASSET_BASE_URL` válido y archivos del build. Ejecutar `scripts/verify-course-material-urls.mts` contra el despliegue autorizado |
| Llamadas | Configuración de Xendra o Retell seleccionada, secreto de herramientas, destino y acuerdo vigentes. Una agenda no autoriza marcar |
| Agenda | `STUDYX_CALL_APPOINTMENTS_ENABLED` y, si se necesita fuera de ventana, plantilla específica aprobada y número exacto; sin plantilla no salir de la ventana operativa |
| Stripe | Firma de webhook y enlaces/planes del entorno correcto. Prueba aislada y sin cobros reales |
| Central | Habilitación, URL/firma, entorno y corte temporal. `?probe=true` en el cron autenticado hace GET de conciliación, nunca alta; devuelve sólo clase de resultado y diagnóstico del emisor efectivo |
| Postventa | Central verificado, plantilla autorizada y configuración de acceso. Contraseña inicial sólo para alumno creado y verificado; no mostrarla en diagnóstico ni en borradores guardados |
| CRM y memoria | Configuración de Sheets y Gemini; distinguir perfil, candidatos, memorias seleccionadas y vectores. Proyectar un candidato no equivale a vectorizarlo |

Con un `payment_id` explícito el probe de Central valida el vínculo a la conversación del mismo ámbito. Una ruta Meta no consulta Botpress para decidir si puede emitir. Un vínculo ambiguo produce retención. Un GET de Central tampoco prueba permisos de POST.

## Apertura del piloto y de toda la línea por bloque

`STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON` es independiente del selector comercial vigente. Para el piloto configurar un solo participante verificado (la prueba del 4497) y únicamente los bloques que se abren. Mantener vacío si no se abre ninguno. La identidad procede del contacto y del ingreso verificados por el proveedor, no del perfil declarado ni del modelo.

```json
{
  "workspaceId": "<UUID del workspace>",
  "wabaId": "<WABA exacta>",
  "phoneNumberId": "<identificador exacto del 4375>",
  "participantPhoneE164": "<E164 verificado del participante>",
  "enabledAt": "<instante ISO de apertura>",
  "blocks": ["calls", "commerce", "post_turn", "media_recovery"]
}
```

### Habilitación general del 4375 (9 de diciembre)

1. Antes del despliegue aplicar y registrar las migraciones faltantes de `20261208010001` a `20261208010007` y después `20261209010001_whatsapp_public_media_recovery.sql`. Son ocho en total respecto de `7e8ae7d`. Verificar con el rol de la aplicación el esquema y los permisos desde `/api/ready/whatsapp`.
2. Validar primero el ejemplo anterior con el 4497. El selector de entrada público permanece igual. Conservar la ruta de Meta, suscripción, número, credenciales y revisión vigentes. No tocar el 7602.
3. Para abrir las mejoras al resto, en **STUDYX_WHATSAPP_STABILIZATION_SCOPE_JSON** reemplazar el campo `participantPhoneE164` por `"mode":"public"`. Nunca enviar ambos ni usar asteriscos. Copiar workspaceId, wabaId y phoneNumberId del selector público del 4375. Fijar `enabledAt` al instante nuevo de apertura en UTC, sin retrocederlo. Coordinar el corte sin llamadas o entregas del piloto en curso. No usar la fecha del piloto. Si se agrega un bloque después, renovar el corte para que no alcance operaciones históricas.
4. Requiere DIRECT y PUBLIC habilitados, `STUDYX_WHATSAPP_PILOT_SCOPE_JSON` público coincidente y permiso `turn`. Conservar los permisos existentes. Revisar `call` para llamadas, `message` para aceptación de promociones, `media` para recuperar adjuntos y `projection` y `followup` para CRM/memoria y seguimientos respectivamente. Cada efecto mantiene sus propias autorizaciones. No habilitar pagos ni altas por ampliar el alcance.
5. Redesplegar Sigma y verificar SHA, `stabilization_mode` (pilot/public/closed), `stabilization_blocks`, comprobación `stabilization_scope`, dueño Meta, revisión y ejecución de whatsapp-recovery, whatsapp-commercial-followups y call-appointments. Un HTTP 200 por sí solo no acredita que los bloques opcionales estén activos. Validar con operaciones nuevas de dos contactos autorizados, comprobando recibos, una sola llamada consentida, audio seguido de texto, promoción y seguimiento sin cruces. Verificar postventa únicamente con pagos y Central de prueba aislados.
6. Para contener un incidente retirar el bloque afectado o vaciar la variable de estabilización y redesplegar. Para volver al piloto restaurar el formato por participante con fecha nueva. Esto detiene continuaciones nuevas, no revierte efectos externos ni apaga la recepción normal del canal. No reproducir trabajos antiguos.

Los marcadores del ejemplo deben sustituirse por datos reales mediante el operador. Una operación anterior a `enabledAt` o posterior al reloj actual queda fuera. Registrar evidencia histórica sigue permitido; un recibo no es autorización genérica. Cada consumidor revalida su bloque, participante y operación exacta. No existe un bloque `receipts`: la evidencia siempre se registra y la autorización pertenece al efecto que quiera continuarla. La apertura no ejecuta el historial. `STUDYX_WHATSAPP_EXPECTED_ROUTE_REVISION`, opcional, permite detectar una revisión distinta de la esperada por el despliegue.

En llamadas, la petición inmediata dura tres minutos antes del intento. El límite posterior a aceptación por el proveedor es otro estado. Una reserva nueva vencida, sin intento ni incertidumbre, puede cerrarse con motivo sin marcar. Las antiguas quedan fuera. `Así es` vale ante la pregunta vigente de disponibilidad; `oki` sólo conserva un acuerdo ya autorizado tras interpretación. Entrada nueva pendiente, negativa, aplazamiento o destino distinto impiden el despacho previo.

El bloque `media_recovery` sólo atiende capturas nuevas posteriores a su apertura. Si un audio o imagen tuvo un fallo transitorio, sigue sin lote y no tiene lease, un texto/etiqueta seleccionada posterior válido del mismo remitente y línea puede crear una prueba durable exacta. El mismo trabajo queda listo una sola vez: al reanudar incorpora la marca de medio no interpretado y el caption original sin descargar ni interpretar el archivo. Una prueba existente no reinicia el backoff en cada barrido. El archivo y ambos ingresos se conservan; una caída entre sus incorporaciones se retoma de forma idempotente. Un caption STOP se atiende antes de cualquier medio. La apertura no revive audios anteriores ni convierte títulos, reacciones o IDs de botones en texto válido.

## Carril de trabajos del sistema (`whatsapp_system_jobs`)

Orden de despliegue: **primero las migraciones `20261214010001` a `20261214010008` (las ocho, en orden), después el backend**. Cada migración corre entera en una transacción (`BEGIN/COMMIT`), de modo que las funciones de claim nunca desaparecen a mitad de `psql -f`. El código nuevo depende de ellas aun con todas las banderas apagadas: llama a `course_bonus_lane_settle` (003), lee `post_call_followup_queued_at` (004) y reclama trabajos del sistema con las firmas nuevas (001), así que desplegarlo antes de aplicarlas rompe envíos que hoy funcionan. Las banderas `STUDYX_LANE_*` nacen apagadas: con las ocho migraciones aplicadas y todas las banderas apagadas el comportamiento de envío es el anterior (cada escritor envía directo).

- Carril del sistema: el drenaje reclama trabajos del sistema siempre que `STUDYX_SYSTEM_JOBS_EXECUTION` sea distinto de `off`, aunque no haya ningún `STUDYX_LANE_*` en `true`, para que un trabajo ya encolado siempre se envíe y cierre su ledger si una bandera se apaga después. Cada escritor sólo encola con su propia bandera `STUDYX_LANE_<TIPO>=true` **y** `STUDYX_SYSTEM_JOBS_EXECUTION` distinto de `off`.
- Kill switch `STUDYX_SYSTEM_JOBS_EXECUTION=off`: los escritores vuelven al camino directo anterior, el drenaje deja de reclamar trabajos del sistema y vuelve a las firmas anteriores de claim; los que ya estaban tomados vuelven a `pending` con espera de 60 s sin contar como fallo. Los trabajos ya encolados quedan quietos hasta reactivar la ejecución.
- Rollback: apagar las banderas `STUDYX_LANE_*` de los escritores, esperar a que `whatsapp_system_job_stats` muestre `pending` (que incluye los `leased`) en 0 manteniendo el drenaje encendido (no `off`), y recién entonces considerar revertir el código. Las migraciones no se revierten.
- El lease de un trabajo del sistema es corto (resto del presupuesto de la invocación más 10 s, máximo 60 s) para que un worker caído frene los turnos del chat sólo unos segundos. Antes de cada envío físico el handler comprueba que su lease siga vigente; si venció, no envía y el nuevo dueño lo hace.

## Diagnóstico acotado y simulación de recuperación

El operador utiliza una conexión de lectura explícita y ejecuta:

```sh
node --import tsx scripts/diagnose-whatsapp-scope.mts \
  --workspace '<UUID>' --waba '<WABA>' --phone-number '<PHONE_ID>' \
  --revision '<REVISION>' --from '<ISO inicio>' --until '<ISO fin>'
```

La ventana máxima es de siete días. Se exige revisión exacta. La transacción usa `REPEATABLE READ, READ ONLY`, timeout de sentencia de tres segundos y timeout de candado de un segundo. El informe muestra conteos/edades/códigos de captura, lotes, trabajos y causas, entregas parciales, reservas de llamadas, material, identidad, CRM y las tres capas de memoria. No muestra textos, correos, teléfonos, tokens, contraseñas ni URLs temporales. Separar fechas anteriores y posteriores a la apertura; no declarar regresión nueva por una fila antigua.

Para revisar una recuperación concreta, añadir **uno** de `--capture-id '<UUID>'` o `--decision-id '<UUID>'`, junto con `--expected-count '<N>'` (0–100). Cuenta distinta, ámbito ajeno o revisión obsoleta fallan. El resultado `recovery_dry_run` sólo propone revisar identidades exactas: informa si pertenecen a la ventana estructural del participante, sin afirmar que su consentimiento/capacidad comercial estén autorizados. Cada efecto debe validarlos de nuevo. El script carece de `--apply` y no llama a consumidores, proveedores ni funciones de reparación. No se ejecutaron reparaciones históricas en esta sesión.

Un envío aceptado sin evidencia de fallo confirmado nunca se repite. Recuperar primero recibos persistidos por identidad exacta. Ante incertidumbre, conservar bloqueo y alertar. Una señal auxiliar fallida no convierte una entrega confirmada en un segundo envío. Pago/alta y notificación son procesos distintos: recuperar un aviso no repite el cobro ni la matrícula.

## Tiempos, escritura y colas

`whatsapp.direct.stage` y `whatsapp.direct.turn_timings` contienen IDs técnicos, revisión, duración, resultado y códigos. `ingress_to_turn_ms` mide última captura→inicio del turno (incluye cola, agrupación y normalización); no es cola pura. Las etapas separan modelo, reparación, perfil y commit; el consumidor añade aceptación de salida, recibo y despacho. No registrar prompts, respuestas, datos personales ni errores libres. Comparar mediana y percentiles por SHA/revisión, separando turnos, reintentos, recibos y silencios. El identificador de decisión puede ser nulo antes del commit.

La señal de escritura se solicita a los cinco segundos desde la última captura mientras continúa el procesamiento. Puede empezar antes de normalizar/coalescer audio. Revalida dueño/revisión y la última entrada; comprueba cada segundo para abortar solicitudes en curso cuando cambian. Se detiene antes del envío, al perder propiedad, ante una entrada nueva o error. Se refresca cada veinte segundos y no cambia la separación de 1,5 s entre burbujas. El acuse HTTP de la petición de señal no prueba que el dispositivo la haya mostrado.

El tiempo **anterior a tomar el trabajo** queda fuera de la garantía de cinco segundos en un runtime ocupado. Medir captura→inicio de trabajo→solicitud de escritura. Mantener los límites, exclusión y barrido duradero existentes; no crear una cola HTTP paralela. Si la edad de cola crece, comprobar trabajos sin causa, leases, recibos y dueño antes de cambiar la ventana de ráfaga. Los plazos reales de Sigma y la visualización en un dispositivo quedan pendientes de la prueba externa autorizada.

## Base local y Docker

`setup-meta-test-db.mjs` conserva el preview aislado en 55583 y permite los puertos locales de pruebas ya autorizados. Sólo crea bases `studyx_whatsapp_preview` o `studyx_pilot_*`; no toma `DATABASE_URL` del shell. Usa credenciales sintéticas y una marca UUID única por base en `meta_test_setup.identity`, con archivo local privado. No copiar estas tablas o secretos locales a producción.

`run-whatsapp-pilot-local.mjs` exige endpoint `127.0.0.1`, puerto aprobado, base `studyx_pilot_*`, rol `orchestrator_role`, credencial sintética de 64 hex y marca que coincida con el servidor. Una dirección interna que PostgreSQL informa dentro de Docker no identifica por sí sola un destino remoto: con `STUDYX_PILOT_DOCKER_CONTAINER` el script comprueba mediante `docker inspect` que el puerto se publica exclusivamente en loopback y que su única red tiene `Internal=true`. Sólo entonces tolera esa dirección interna del servidor; nunca acepta un endpoint de un rango privado genérico. La base Docker debe prepararse con el mismo contrato de marca y credencial sintética, y el operador debe verificar su aislamiento antes de crear la marca local.

Los procesos hijos utilizan el preload que bloquea sockets externos y transportes inesperados. No cargar archivos `.env` en el worktree del ensayo. Los resultados sintéticos prueban mecánica y persistencia; no prueban naturalidad de un modelo real, saldo de proveedor ni permisos externos. La rama H se prueba en PostgreSQL nativo local; Docker real queda pendiente si no hay daemon disponible.

## Identidad sin teléfono y reversión

Actualmente un identificador de negocio sin teléfono verificable no puede crear una identidad telefónica bajo el contrato global de `contacts.phone`. Medir esos casos como identidad retenida, conservar la captura y no inventar números. La ampliación necesita un diseño aislado: identidad de canal por workspace+WABA+número+sender_id, contacto independiente del teléfono, migración de unicidad y permisos/RLS, pruebas de colisión y reversión. No fusionar por teléfono ni mezclar esta ampliación con el arreglo urgente. Hasta tener teléfono y consentimiento verificados, no autorizar llamadas, pago o alta que los requieran.

Antes de anunciar apertura, Lucas confirma SHA, permisos, migraciones pendientes y programación real de los crons existentes. Probar por separado conversación nueva, llamada consentida y posllamada, agenda confirmada y pago/alta de prueba aislados. Ante duplicación, llamada no consentida, mezcla de contactos o cobro incorrecto: cerrar únicamente el bloque afectado, preservar IDs y evidencia y volver al código compatible. No revertir a ciegas datos, pagos ni efectos externos; no volver a ejecutar reservas históricas al retornar.

## Entrega, migraciones y reparación explícita

El [handoff de estabilización del 8/12](../reports/meta-stabilization-20261208/handoff.md) enumera migraciones 01–07, variables, prueba 4497→4375 y reversión compatible. Instalar sólo las faltantes antes del backend nuevo; conservar el esquema aditivo al volver al código anterior. Las siete se ensayaron en PostgreSQL 17 local, desde cero y sobre la versión anterior. Las funciones nuevas tienen permisos runtime restringidos. El código anterior pasó 21/21 con el esquema final. [Verificación completa](../reports/meta-stabilization-20261208/verification.md): candidato `82dd583`, tipos/lint/build aprobados, 1.307 unitarias y 591 integraciones aprobadas después de correcciones enfocadas, un smoke opcional omitido y 20 preview. Architect aprobó el cierre técnico local. La apertura y aceptación real son pasos separados de Lucas.

`diagnose-whatsapp-scope.mts` continúa sin escrituras. Para una reparación expresamente autorizada existe un CLI distinto: `node --import tsx scripts/repair-whatsapp-operation.mts --scope-file '<archivo-privado.json>'`, dry-run por defecto y conexión explícita `STUDYX_REPAIR_DATABASE_URL`. Sólo `--apply --approve '<review_fingerprint>'` permite aplicar el mismo scope revisado; exige `expectedCount:1`, dueño/revisión exactos y precondiciones nuevamente comprobadas. Sus únicas acciones son cancelar una solicitud de llamada probadamente no intentada o enlazar un legacy con evidencia completa; no reenvía mensajes, marca, cobra, matricula ni hace replay de colas. Campos exactos, límites y procedimiento: [CLI del handoff](../reports/meta-stabilization-20261208/handoff.md#cli-de-reparación-controlada). No se ejecutaron reparaciones históricas reales.

## Emma v222 con prompt v130 y Meta directo

1. Si la base tiene instaladas las ocho migraciones de estabilización hasta 20261209010001, aplicar sólo la pendiente `20261209010002_emma_pending_call_consent.sql` antes del código. Verificar que exista `public.agent_decisions.preserved_call_id` de tipo UUID. No rellenar decisiones históricas.
2. Integrar la rama en main y desplegar en Sigma. Conservar webhook, rutas, credenciales y número actual. Verificar el SHA en `/api/health` y el diagnóstico autorizado en `/api/ready/whatsapp`. Confirmar los permisos actuales de llamadas y de `projection`. Esta versión no incorpora variables permanentes.
3. Con una venta de prueba con enlace enviado, al expresar dudas Emma puede invitar a hablar si el enlace sigue vigente y sin cobro en proceso. La invitación conserva el paquete y requiere consentimiento para llamar. Verificar una sola reserva y una sola llamada tras el pedido inmediato con datos completos. No reciclar turnos antiguos.

### Recuperar una sola fila retenida de Sheets

Ejecutar desde el checkout desplegado, en un proceso de confianza con las variables vigentes de Sigma, acceso al mismo Postgres y la misma hoja. Definir `STUDYX_RECOVERY_PARTICIPANT` sólo en esa sesión con el teléfono completo en formato internacional con +. Comprobar que corresponde al contacto autorizado. La primera ejecución valida el destino sin modificar filas.

```sh
npx --no-install tsx --tsconfig tsconfig.whatsapp-direct.json scripts/recover-whatsapp-lead.mts
```

Sólo si devuelve `preview` y corresponde al contacto buscado, repetir con la huella recién obtenida.

```sh
npx --no-install tsx --tsconfig tsconfig.whatsapp-direct.json scripts/recover-whatsapp-lead.mts --apply=HUELLA
unset STUDYX_RECOVERY_PARTICIPANT
```

La herramienta exige una única fila de lead en espera retenida por PILOT_SCOPE_DENIED, sin intentos, reserva, origen previo ni orden protegido. Revalida captura, ruta y permisos y reconstruye la proyección desde el estado confirmado. Ante un cambio entre ambas ejecuciones, revisar el destino y repetir la vista previa. Ante denegación, revisar el permiso de proyección y la configuración de la hoja sin levantar la protección global. `queued` indica que el envío sigue pendiente. Verificar la misma fila en estado `projected` y en Sheets tras el próximo procesamiento autorizado. El barrido de respaldo está previsto a las 03:40 UTC según vercel.json. No ejecutar un barrido global para probar un caso individual.


## Invitaciones y envíos pendientes de confirmación

Aplicar las migraciones `20261213010001` y `20261213010002` antes de publicar esta versión. La primera vincula cada nueva invitación de Emma por Meta a la burbuja que la contiene y al ciclo de venta. La invitación consume un cupo al confirmar el envío y el cron de silencio descarta una invitación que ya salió en ese turno. La segunda permite que otros contactos de la línea continúen cuando un envío queda incierto.

En `/api/ready/whatsapp`, la comprobación `uncertain_contact_sends` avisa si quedan envíos sin resolver. El proceso de recuperación y los recibos entrantes pueden confirmar el intento por su identificador de Meta o, si se perdió la respuesta HTTP, por un recibo que identifique el intento y al destinatario. Mientras falte esa evidencia, conservar el intento para conciliación y evitar su reenvío manual. El cambio de dueño del número espera a que se resuelvan las reservas pendientes.
