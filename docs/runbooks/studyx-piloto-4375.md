# Piloto 4375 — entrega local y ventana posterior

Fecha: 2026-12-07. Este documento complementa `studyx-meta-sigma.md` y no autoriza un corte.
Base de Lucas: `4e5a92fbebbbf130b1877741af0c755ff8daf3c8`. Brain v218, prompt v127,
DeepSeek `deepseek-v4-flash`, planificación comercial apagada: conservar sin cambios.

## Estado comprobado y límites

- Sigma `/api/health` respondió con la base anterior. GET del webhook respondió 404;
  esto acredita captura desactivada en esa consulta, no el valor del interruptor de respuesta.
- Admisiones tiene WhatsApp activo/registered y apunta a Sigma. Por GET de Meta se
  verificaron app → WABA → identificador del número terminado en 4375, app suscrita,
  `messages`, token válido y permisos `whatsapp_business_management`/`whatsapp_business_messaging`.
  Los campos de expiración observados valían cero; volver a verificar en la ventana.
- El callback efectivo consultado tenía únicamente `application`, sin override de número.
  Su destino exacto y la instantánea de la app están en archivos privados separados.
  Esto no acredita permiso de modificación. No se cambió Meta ni Botpress.
- El conector Vercel disponible sólo tiene acceso al equipo personal; no permitió
  inspeccionar el despliegue Sigma de Lucas. Flags, DB, variables y scheduler efectivos
  de Sigma requieren comprobación de Lucas; no se deduce ausencia por no verlos localmente.
- La entrega privada contiene los seis valores de Meta y el verificador original de Botpress para el retorno, además de un verificador nuevo
  generado una vez para el piloto. No se activó ni reemplazó el verificador de Botpress.
  DEEPSEEK_API_KEY y CRON_SECRET existen como nombres de secretos de Admisiones; sus
  valores no se exportaron. No copiar claves de otro entorno.

## Configuración que debe confirmar Lucas

Para el seguimiento de 15 minutos ver [activación de v127](../reports/seguimiento-llamada-silencio-2026-12-07.md). Mantener el temporizador apagado durante la captura y el primer intercambio. La autorización para enviar una invitación por chat es independiente del permiso para efectuar llamadas.

| Variable | Función | Evidencia / acción |
|---|---|---|
| WHATSAPP_CLOUD_APP_SECRET | HMAC de POST | Disponible en entrega privada |
| WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN | Challenge del nuevo destino | Disponible; dedicado al piloto, aún sin activar |
| WHATSAPP_CLOUD_BUSINESS_ACCOUNT_ID | WABA exacta | Disponible; pertenencia comprobada |
| WHATSAPP_CLOUD_PHONE_NUMBER_ID | Emisor exacto | Disponible; 4375 comprobado |
| WHATSAPP_CLOUD_ACCESS_TOKEN | API Meta | Disponible; alcance leído, volver a verificar |
| WHATSAPP_CLOUD_GRAPH_API_VERSION | Versión fijada | v26.0 observada en cabecera de Meta; disponible en privado |
| BUSINESS_WORKSPACE_SLUG | Workspace operativo | Lucas verifica contra DB de destino |
| DATABASE_URL / roles | Datos operativos | Conservar configuración de Lucas; comprobar identidad y permisos |
| DEEPSEEK_API_KEY | Motor de Emma | Confirmar presencia y entorno de Sigma; no exportada |
| CRON_SECRET | Autorización de consumidores | Confirmar valor vigente en Sigma; no exportado |
| STUDYX_WHATSAPP_CAPTURE_ENABLED | Captura durable | Desplegar primero true, respuesta false |
| STUDYX_WHATSAPP_DIRECT_ENABLED | Consumo y salida | False hasta completar ventana coordinada |
| STUDYX_WHATSAPP_PILOT_SCOPE_JSON | Identidad y permisos del piloto | Nueva; obligatoria y sin comodines |
| STUDYX_PUBLIC_ASSET_BASE_URL | PDF e imagen | Confirmar dominio definitivo y 114 rutas públicas |
| Proveedores de audio/voz/pagos/Central/Sheets | Efectos externos | Confirmar presencia y entorno sin copiar valores; mantener efectos fuera de alcance deshabilitados |

Forma del selector, sin valores reales:

```json
{"workspaceId":"UUID verificado","wabaId":"ID de la entrega privada","phoneNumberId":"ID de la entrega privada","participantPhoneE164":"teléfono internacional completo verificado del 4497","allowedEffects":["turn","message","media"]}
```

No usar sufijos para autorizar ni completar el teléfono de memoria. La identidad completa
del participante se confirma por canal seguro antes de configurar el selector.
Config faltante, parcial, duplicada o inválida deniega la salida Meta. Se comprueban
workspace, WABA, emisor, participante persistido y destino efectivo. Botpress conserva su
propiedad. Los efectos `call`, `payment`, `enrollment`, `post_sale`, `followup`, `projection`
requieren permiso explícito adicional e infraestructura aislada. El selector no convierte
un proveedor comercial en sandbox. Mantener esos efectos excluidos en el primer ensayo. Los trabajos financieros y CRM independientes del chat conservan sus contratos originales; cada vía relee su registro canónico. Una fuente explícita inválida o una huella Meta no puede tomar esa excepción.

## Prueba reproducible exclusivamente local

Usar dependencias fijadas por ambos lockfiles y PostgreSQL local con pgvector/pgcrypto
en `extensions`, roles canónicos, migraciones hasta `20261207010003` y semilla sintética.
No reutilizar DB compartida, túnel ni `.env.local`. La base debe llamarse `studyx_pilot_*`
y escuchar en 127.0.0.1:54322 o 55432–55435. El comando comprueba servidor, DB y migración.

```sh
TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/studyx_pilot_coordinator node scripts/run-whatsapp-pilot-local.mjs --tests
TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/studyx_pilot_coordinator node scripts/run-whatsapp-pilot-local.mjs --next
```

`--tests` exige ambos archivos de tests y ejecuta HTTP e aislamiento. `--next` exige un
build local previo y levanta `next start` sólo en loopback, con un puerto nuevo, una
identidad sintética nueva y el `after` real. Ambos crean un entorno limpio; el preload
bloquea sockets externos y rechaza destinos inesperados. Sólo el modo Next intercepta
las respuestas estructuradas de DeepSeek y Meta. No utilizar este simulador para tráfico real.
El directorio temporal de evidencia lo imprime el comando; no contiene credenciales reales.
Si faltan DB, migración, build o interceptores, corregir el prerrequisito; no retirar guardas.

## Colas y cuarentena

Aplicar sólo las pendientes, primero `20261207010002` (aislamiento) y después `20261207010003` (invitaciones). Lucas informó
que `20261207010001` ya estaba aplicada: no repetir migraciones antiguas en Sigma.

Capturas durante pausa, captura sola, config inválida o de un tercero quedan retenidas.
La duplicación del webhook no cambia su elegibilidad. Habilitar respuesta, ampliar o
quitar el selector no libera el historial. Los mensajes nuevos del participante autorizado
se procesan; la cola ajena no consume intentos ni bloquea esa cola. Los recibos se concilian
por cuenta e intento confirmado, incluso sin remitente, sin habilitar nuevos efectos.

Hay marcas independientes `pilot_quarantined_at` y `pilot_quarantine_reason` en inbox,
payments, fulfillment_jobs, sheet_projection_rows, post_sale_notifications y las tablas
de seguimientos, citas y llamadas. Reservas,
claims, retries y upserts respetan esas marcas. No se cambia el estado financiero ni se
borra evidencia de envíos inciertos. Seguimientos Meta aún no enviados pueden quedar
blocked/cancelled con `PILOT_SCOPE_DENIED`. No se usan leases infinitos ni liberación automática.
El flag de respuesta apagado pausa trabajos previamente autorizados; no los convierte por sí solo en ajenos. Las capturas nuevas durante esa pausa siguen retenidas.
No borrar marcas para probar: cualquier recuperación exige conciliación manual y una
operación posterior auditada que conserve IDs, intentos, recibos y linaje.

Si escribe un tercero, el webhook firmado se conserva sin generar turno ni efectos de
venta por Meta. Thiago y Lucas deben asignar atención humana y revisar esos ingresos;
no prometer que Botpress responderá mientras el número pertenezca a Meta.

Consulta agregada, sólo lectura, sin teléfonos ni cuerpos:

```sh
PGSERVICE=studyx_sigma_readonly psql -v workspace_id="$VERIFIED_WORKSPACE_ID" -v waba_id="$VERIFIED_WABA_ID" -v phone_number_id="$VERIFIED_PHONE_NUMBER_ID" -f docs/runbooks/studyx-piloto-4375-pending.sql
```

`studyx_sigma_readonly` es un servicio de conexión privado configurado por Lucas (credenciales fuera de argumentos y logs); no crear aquí una conexión a producción.

El diagnóstico de ventana usa exclusivamente WhatsApps capturados en Meta; ausencia es
ventana no verificada/cerrada, nunca permiso. No representa una certificación de entrega.
La consulta fue validada localmente; no se ejecutó contra datos compartidos.

## Pasos posteriores exactos — no ejecutados por esta entrega

1. Lucas importa el bundle según `PARA-LUCAS.md`, revisa el diff y confirma la base,
   roles, workspace, variables y aislamiento de proveedores. Aplica sólo las migraciones pendientes en el orden indicado arriba. Despliega con captura true,
   respuesta false, selector completo y Botpress como dueño. Confirma SHA y salud.
2. Verifica challenge y POST firmado sobre el dominio definitivo previsto:
   `https://studyx-agente-ventas-sigma.vercel.app/api/webhooks/whatsapp`. Confirma rechazo
   de firma/cuenta/número/participante ajenos y que las capturas retenidas no se liberan.
   No usar números reales para crear una cola que vaya a enviarse después.
3. Compara estado actual de app/WABA/número/callback con las instantáneas privadas.
   La app puede afectar otros números: conservar destino/suscripciones exactos y preferir
   un cambio acotado al 4375 si el operador tiene permiso y confirma su alcance. La
   [referencia de Meta](https://www.postman.com/meta/whatsapp-business-platform/request/l6a09ow/override-callback-url)
   explica el override de WABA; no usarlo sobre una WABA compartida sin revisar todos sus números.
4. Ejecuta el inventario agregado antes del cambio. Concilia reservas, envíos iniciados,
   intentos inciertos y trabajos viejos. Coordina la pausa del 4375 en Botpress. Cambia
   la ruta a paused con revisión creciente; no fuerza tokens ni reasigna trabajos viejos.
5. El operador realiza el cambio de callback/suscripción autorizado conservando `messages`. Con la fotografía actual (sólo callback de aplicación), un override autorizado únicamente del 4375 conserva el destino de aplicación para los demás números; confirmar esta capacidad y su permiso antes de actuar.
   Verifica recepción y ausencia de dos emisores. Lucas cambia la ruta a meta y habilita
   respuesta sólo con el selector exacto. Mantén recovery existente cada minuto; no
   agregues ni dispares globalmente course-bonus-followups ni sus pendientes históricos.
6. Sólo entonces Thiago envía un «Hola» desde el 4497 completo verificado. Correlaciona
   ingreso, decisión, intento, ID Meta y delivered/read: exactamente una respuesta Meta
   y ninguna de Botpress. Continúa con los materiales y recorridos que se hayan habilitado
   expresamente. La aceptación con DeepSeek real se registra aparte; esta entrega no la acredita.
7. Pausa inmediatamente la salida ante cualquier destinatario ajeno, duplicado o dos
   proveedores activos. Investiga silencio después de 60 s y pausa si no puede explicarse;
   después de 120 s sin progreso exige conciliación de lease, nunca reenvío por timeout.
   Antes de continuar, la cola permitida no debe tener trabajos vencidos sin diagnóstico.
   Registra alarmas para edad de cola, contador de salidas, errores y discrepancias de recibos.

## Administración de propietario y retorno

Las funciones probadas son `whatsapp_route_create(uuid,text,text,text)` y
`whatsapp_route_change(uuid,text,text,bigint,text)`. Para una ruta existente usar sólo
`change`; verificar revisión actual, nunca adivinarla. Ejemplo para la ventana autorizada:

```sql
BEGIN;
SELECT owner,revision,reservation_token IS NOT NULL AS busy,reservation_uncertain
FROM studyx_private.whatsapp_routes
WHERE workspace_id=:'workspace_id'::uuid AND waba_id=:'waba_id' AND phone_number_id=:'phone_number_id'
FOR UPDATE;
-- El operador suministra expected_revision y next_owner tras revisar la fila.
SELECT * FROM studyx_private.whatsapp_route_change(
  :'workspace_id'::uuid,:'waba_id',:'phone_number_id',:'expected_revision'::bigint,:'next_owner');
COMMIT;
```

El retorno es meta → paused → botpress, con revisiones nuevas y las mismas comprobaciones
de reserva/incertidumbre. Detener primero respuesta directa, conciliar el ID del proveedor,
restaurar callback/suscripciones previos desde el archivo privado (si sólo se agregó un override de número, retirarlo y comprobar que vuelve al callback de aplicación, sin modificarlo) y reanudar sólo al dueño
confirmado. No liberar una salida incierta para repetirla, no borrar credenciales ni
reasignar snapshots antiguos automáticamente. Un webhook legado con dueño paused/meta
responde 409 y conserva el rechazo sin persistir el ingreso de venta.

La apertura general, el corte real y la aceptación comercial requieren decisiones posteriores.
