# StudyX · Prueba privada del 7602 en el Supabase de Lucas

16/12/2026 · Estado de preparación. El piloto sigue sin autorización de activación.

Se usa el mismo Supabase de StudyX y el workspace `studyx`. Queda reemplazado el procedimiento anterior `piloto-7602/01-lucas-sql.sql`. Ese archivo podría asociar al piloto una ficha existente del 4375. No ejecutarlo. No borrar conversaciones, mover contactos, cambiar rutas de Sigma, deshabilitar índices ni dar permisos de administrador al piloto.

## 1. Lo primero que necesitamos de Lucas

Desde una terminal con psql ya conectada a StudyX y permisos de lectura sobre las tablas de la aplicación, definir `TESTER_E164` con el teléfono completo del tester terminado en 4497, incluido el signo más. Luego correr sólo este archivo de lectura.

```sh
psql -X -v participant_e164="$TESTER_E164" -f 00-diagnostico.sql
```

La consulta se ejecuta en READ ONLY, termina con ROLLBACK y devuelve indicadores de estado. Compartir la única fila sin incluir la conexión ni el número. También confirmar si el usuario de aplicación thiago_dev hereda los permisos de orchestrator_role. Si no hereda, verificar sus permisos efectivos antes de cambiar nada.

| Resultado | Acción |
| --- | --- |
| REVISAR_PARAMETRO | Verificar que se pasó el 4497 completo en formato internacional. |
| DETENER_DIRECT_THREAD_CONFLICT | Hay otro chat abierto. No vincular, trasladar ni cerrar el chat. Devolver resultado a Thiago. |
| DETENER_IDENTIDAD_COMPARTIDA, DETENER_CONTACTO o DETENER_VINCULO_PENDIENTE | No ejecutar el alta de la ruta ni reutilizar el contacto. Revisar con Thiago la separación de la ficha y la memoria por línea. |
| FALTA_PREPARAR_BASE | Revisar el workspace y las migraciones abajo. Volver a correr el diagnóstico antes de avanzar. |
| FALTA_RUTA | Con identidad resuelta, permisos revisados y acuerdo de activación, ver la sección 3. |
| VERIFICAR_PERMISOS_Y_READINESS | La ruta ya existe. Devolver la revisión y verificar permisos. |

## 2. Cambios para revisar por separado

El ZIP contiene dos ramas Git acotadas. Ambas parten de bd04b321228b529bff4fd546b6c07875d552b4fa. No incluye la rama experimental de Vercel. Si los cambios ya están integrados, no duplicarlos. Desde un clon que contenga ese commit, usando el directorio del ZIP en PAQUETE, se pueden importar para revisión sin cambiar main.

```sh
(cd "$PAQUETE" && shasum -a 256 -c SHA256SUMS)
git bundle verify "$PAQUETE/02-whatsapp.bundle"
git bundle verify "$PAQUETE/03-permisos-pagos.bundle"
git fetch "$PAQUETE/02-whatsapp.bundle" refs/heads/codex/7602-migraciones-v2:refs/remotes/paquete7602/whatsapp
git fetch "$PAQUETE/03-permisos-pagos.bundle" refs/heads/codex/reconciliation-permissions:refs/remotes/paquete7602/permisos
git diff --stat bd04b321 paquete7602/whatsapp
git diff --stat bd04b321 paquete7602/permisos
```

- `02-whatsapp.bundle` · bf1aec2add59aaded9d75ac791a2cfc798d4bdff. Reclamación de lotes y diagnóstico de intentos, con permisos acotados. Si faltan, tras revisión e integración en main, Lucas aplica y registra las tres migraciones en orden, juntas en una transacción. Primero 20261217010001, luego 20261217010002 y por último 20261217010003. No exponer las funciones entre pasos.
- `03-permisos-pagos.bundle` · 68680373d227fffdab0a3298bd13806596dc7247. Corrección de permisos y search_path de payment_requires_reconciliation_v1. Independiente del arranque del chat. Revisar, integrar en main y aplicar separada con su propia transacción, 20261217020001.
- `comprobar-permisos.sql` · sólo lectura. Tras las migraciones comprobar las cinco filas y todos los indicadores en verdadero. Antes del cambio de pagos, la fila de esa función puede seguir pendiente.

Lucas controla las escrituras y el registro en schema_migrations. No aplicar cambios de la copia de Vercel en Sigma. No se pide un despliegue de Sigma para diagnosticar el contacto.

## 3. Ruta, únicamente con el contacto resuelto

Si el resultado es FALTA_RUTA, con los cambios anteriores de WhatsApp integrados, acordar primero con Thiago el momento de activación. El script sólo registra la ruta Meta del 7602 en el workspace existente, valida el historial y devuelve el identificador del workspace y la revisión. Si existen datos de otra línea para el participante, aborta. No crea ni enlaza fichas. Usar psql con ON_ERROR_STOP y no forzar el avance si falla.

```sh
psql -X -v participant_e164="$TESTER_E164" -f 01-solo-ruta.sql
psql -X -v participant_e164="$TESTER_E164" -f 00-diagnostico.sql
```

Un diagnóstico favorable es una foto del momento. No garantiza exclusividad futura. El índice conversations_one_open_per_channel_uq permite una sola conversación abierta por contacto y canal. Además, contacts.phone es único. Si el contacto ya opera en Sigma hay que resolver la separación por línea antes de encender el piloto. Cambiar sólo la consulta de ingreso o el índice dejaría compartidos perfil, permisos de canal, memoria y trabajos sin conversación. Mantener el contacto original, sus pagos y sus altas intactos.

## 4. Lo gestiona Thiago

Con el resultado favorable, comprobar el proyecto de Vercel studyx-emma-piloto-7602 y el usuario thiago_dev con conexión TLS al Supabase de Lucas. Preparar configuración y versión juntas sin entregar la conexión al código anterior. Usar el workspace verificado, la WABA y la línea del 7602, el participante 4497, STUDYX_7602_GUARD=7602, STUDYX_LEGACY_ROUTES_OWNER=false y acceso público apagado. Comprobar los tres enlaces de prueba y el modelo de imágenes. Sin secretos de cobro real, voz, altas, Sheets o postventa en la primera etapa.

Para una sesión manual, con CRON_SECRET del piloto en el entorno y el SHA completo de la versión verificada, ejecutar desde la rama del piloto `node scripts/piloto-7602/vigilar.mjs "$SHA" 30`. Ejecuta una comprobación por minuto durante 30 minutos. El proceso valida la versión antes de cada recuperación y se detiene si cambia. La programación diaria de Vercel no cubre las interrupciones entre turnos. Para servicio permanente hay que activar una ejecución por minuto independiente del equipo local.

Validar la ruta, los permisos, el último pulso, el webhook y una única respuesta al 4497. Verificar que la suscripción anterior de Meta no conteste también. La prueba de texto y materiales no incluye llamadas, pagos, altas ni postventa. Si hay problemas, frenar la sesión, pausar el despliegue del piloto y conservar los registros. No restaurar código antiguo con la nueva conexión.
