# Resumen y agenda posllamada de StudyX

## Contrato para Lucas (Agente B)

- Agregar el campo opcional booleano `enviar_resumen_whatsapp` a la herramienta `registrar_resultado` de B. Usar `true` **sólo si B le dijo al cliente que enviaría el resumen por WhatsApp**. Registrar el resultado antes de colgar y pasar los nombres canónicos en `resumen` o `call_summary`. Si hablaron de varios cursos pero no hubo compromiso, omitir el campo o usar `false`. La mera nota no autoriza un envío. Para un paquete aceptado se mantiene el contrato de checkout v4 con sus códigos de catálogo. El resumen prometido no requiere agendar una cita.
- B puede tomar la iniciativa y proponer otra llamada. Sólo cuando el cliente acepta un día y hora, resolver la zona horaria y llamar a `agendar_seguimiento`. Ejemplo de argumentos: `{"cuando":"2026-12-04T15:00:00-03:00","canal":"llamada","motivo":"Retomar dudas sobre el paquete","confirmado_por_cliente":true}`. Confirmar al cliente que quedó agendado exclusivamente si el recibo devuelve `seguimiento.agendado: true` y `seguimiento.confirmado: true`. Si la persona pide tiempo y no acuerda llamada, registrar el resultado adecuado, no `seguimiento_agendado`.
- No hacer una segunda llamada desde Retell/Xendra por cuenta propia. StudyX escribe al llegar la hora de la cita. Un sí actual en el chat de ese recordatorio habilita la reserva y el despacho PSTN existentes. Silencio, chat, rechazo, vencimiento, cambio de hora o falta de confirmación no autorizan marcar.
- El orquestador envía `whatsapp_agenda_hasta` como variable opcional de Xendra/Retell en ISO 8601 (UTC). Es el **límite exclusivo** para proponer una cita con recordatorio de texto libre en ese chat, con dos minutos de margen operativo. Xendra tiene que reenviar la variable a Retell si su integración filtra variables. B interpreta el día y la hora en la zona que acuerde con el cliente, sólo propone un horario anterior al límite y espera el recibo del orquestador antes de confirmarlo. Si la variable falta o ya venció, no ofrece una cita automatizada. El backend vuelve a verificar la ventana al agendar. El límite proviene del último WhatsApp entrante, nunca de la hora de la llamada.
- Emma redacta el recordatorio en sus propias palabras, con una pregunta clara sobre si puede atender ahora y la opción de seguir por chat. Los ejemplos de redacción no son textos literales obligatorios.

## Activación en el entorno de Lucas

1. Aplicar la migración nueva después de las migraciones de checkout v4 y destino de llamada. Los registros de agenda anteriores quedan sólo como evidencia, sin ejecución automática.
2. Verificar primero que Xendra acepte y reenvíe la variable opcional `whatsapp_agenda_hasta`. Desplegar el backend antes de que B empiece a enviar los nuevos campos a las herramientas. Configurar un disparador **cada minuto** para `GET /api/cron/call-appointments`, autenticado con el `CRON_SECRET` existente. El cron diario posllamada no es puntual para citas. Puede usarse Vercel Cron si el plan admite esa frecuencia o el programador ya operado por Lucas. No se reemplaza el cron original.
3. Reutilizar el Botpress de Admisiones y su egress vigente. El alcance inicial se limita a la ventana de texto libre de 24 horas desde el último WhatsApp entrante. Dejar las tres variables de plantilla vacías. Si luego se aprueba ampliar el alcance, configurar el nombre, idioma y Phone Number ID de Admisiones en `STUDYX_CALL_APPOINTMENT_TEMPLATE_NAME`, `STUDYX_CALL_APPOINTMENT_TEMPLATE_LANGUAGE` y `STUDYX_CALL_APPOINTMENT_BOT_PHONE_NUMBER_ID`. La plantilla, aprobada en esa WABA y **sin variables**, debe tener este texto exacto:

   > Hola, habíamos quedado en retomar a esta hora. Podés atender una llamada ahora? Si preferís, seguimos por chat.

   No incluir promociones ni cambios de condiciones en la plantilla. Dentro de la ventana se mantiene el texto de Emma, no la plantilla.
4. Probar la cita con un contacto autorizado en el entorno de prueba: cita → un recordatorio → silencio o chat, cero llamadas. En una segunda cita, aceptar después del recordatorio → una sola llamada. Verificar además un envío fuera de la ventana con la plantilla antes de usarlo allí. Sólo después activar `STUDYX_CALL_APPOINTMENTS_ENABLED=true` en el entorno elegido y habilitar el uso del nuevo campo en B.

No hacen falta claves nuevas. Si falta la plantilla y no hay una ventana libre que cubra la cita, no se presenta como automatizada. No se intenta enviar por otro número o por Telegram.


## Seguimiento sólo por chat desde Emma

- Emma puede sugerir retomar un tema en cualquier momento útil de la asesoría. Guarda la cita sólo cuando el cliente acepta el horario por WhatsApp o pide explícitamente que le escriba a esa hora. Dudas de día, hora o zona se aclaran antes de confirmarla.
- Emma retoma el tema con un mensaje propio al llegar la hora. Usa el mismo chat y sólo texto libre dentro de la ventana vigente. No usa plantillas, no ofrece una llamada en ese mensaje y no crea autorización para marcar. Si el cliente pide una llamada después, rigen las reglas normales de llamadas.
- Aplicar `20261203020001_agent_a_chat_followups.sql` además de la migración de citas posllamada, desplegar el backend compatible y publicar el brain v218 / prompt v126 en Botpress Admisiones. Reutilizar el mismo disparador de cada minuto. Activar `STUDYX_CHAT_FOLLOWUPS_ENABLED=true` de forma independiente del flag de citas de voz. No requiere ninguna modificación en Xendra/Retell ni claves nuevas.
- Probar con un contacto autorizado una cita aceptada a pocos minutos: un mensaje sobre lo acordado, ninguna llamada. Una oferta que no aceptó y un horario fuera de la ventana no deben generar envíos. Si se cancela o el chat deja de estar habilitado antes de la hora, tampoco se envía.
