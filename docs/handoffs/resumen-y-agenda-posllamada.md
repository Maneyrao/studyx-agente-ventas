# Resumen y agenda posllamada de StudyX

## Contrato para Lucas (Agente B)

- En `registrar_resultado`, pasar `call_summary` con los cursos canónicos que hablaron y el resultado real. En `compromiso_pendiente`, pasar qué quedó por enviar. El texto no autoriza regalos. Para un paquete aceptado se mantiene el contrato de checkout v4 con sus códigos de catálogo. El mensaje posllamada debe recapitular incluso sin cita.
- B puede tomar la iniciativa y proponer otra llamada. Sólo cuando el cliente acepta un día y hora, resolver la zona horaria y llamar a `agendar_seguimiento`. Ejemplo de argumentos: `{"cuando":"2026-12-04T15:00:00-03:00","canal":"llamada","motivo":"Retomar dudas sobre el paquete","confirmado_por_cliente":true}`. Confirmar al cliente que quedó agendado exclusivamente si el recibo devuelve `seguimiento.agendado: true` y `seguimiento.confirmado: true`. Si la persona pide tiempo y no acuerda llamada, registrar el resultado adecuado, no `seguimiento_agendado`.
- No hacer una segunda llamada desde Retell/Xendra por cuenta propia. StudyX escribe al llegar la hora de la cita. Un sí actual en el chat de ese recordatorio habilita la reserva y el despacho PSTN existentes. Silencio, chat, rechazo, vencimiento, cambio de hora o falta de confirmación no autorizan marcar.

## Activación en el entorno de Lucas

1. Aplicar la migración nueva después de las migraciones de checkout v4 y destino de llamada. Los registros de agenda anteriores quedan sólo como evidencia, sin ejecución automática.
2. Desplegar el backend y configurar un disparador **cada minuto** para `GET /api/cron/call-appointments`, autenticado con el `CRON_SECRET` existente. El cron diario posllamada no es puntual para citas. Puede usarse Vercel Cron si el plan admite esa frecuencia o el programador ya operado por Lucas. No se reemplaza el cron original.
3. Reutilizar el Botpress de Admisiones y su egress vigente. Para fuera de las 24 horas, configurar nombre, idioma y Phone Number ID del número de Admisiones en `STUDYX_CALL_APPOINTMENT_TEMPLATE_NAME`, `STUDYX_CALL_APPOINTMENT_TEMPLATE_LANGUAGE` y `STUDYX_CALL_APPOINTMENT_BOT_PHONE_NUMBER_ID`. La plantilla, aprobada en esa WABA y **sin variables**, debe tener este texto exacto:

   > Hola, habíamos quedado en retomar a esta hora. Podés atender una llamada ahora? Si preferís, seguimos por chat.

   No incluir promociones ni cambios de condiciones en la plantilla. Dentro de la ventana se mantiene el texto de Emma, no la plantilla.
4. Probar la cita con un contacto autorizado en el entorno de prueba: cita → un recordatorio → silencio o chat, cero llamadas. En una segunda cita, aceptar después del recordatorio → una sola llamada. Verificar además un envío fuera de la ventana con la plantilla antes de usarlo allí. Sólo después activar `STUDYX_CALL_APPOINTMENTS_ENABLED=true` en el entorno elegido y habilitar el uso del nuevo campo en B.

No hacen falta claves nuevas. Si falta la plantilla y no hay una ventana libre que cubra la cita, no se presenta como automatizada. No se intenta enviar por otro número o por Telegram.
