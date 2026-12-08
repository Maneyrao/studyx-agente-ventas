# StudyX · Apertura de Emma por Meta directo en el 4375

Entrega incremental sobre ff9b9c4, integrado por Lucas en e8474876. Conserva el brain v218 y el prompt v127. Ninguna clave va en este paquete. No cambiar el 7602 ni las aplicaciones de otros números.

## Lucas · preparar Sigma antes de mover el canal

1. Desde la carpeta descomprimida, verificar los hashes y guardar la ubicación del bundle. En el repositorio studyx-agente-ventas verificar la base y traer la rama de revisión. Si main avanzó, revisar el diff y los conflictos antes de integrar. El bundle sólo necesita el ancestro ff9b9c4.
2. Aplicar y registrar primero 20261207010004_whatsapp_public_channel.sql por el proceso habitual de Sigma. No repetir 10001–10003. Incluso en piloto el código nuevo necesita la columna public_capture. Si ya existe otra migración con ese número, detener la integración y conciliar.
3. Ejecutar studyx-public-4375-check.sql en modo lectura con las variables psql waba_id y phone_number_id verificadas. Esperar un workspace activo, tres comprobaciones verdaderas, ninguna reserva ocupada o incierta y conciliar cada trabajo sin terminar. Si no hay ruta, crearla explícitamente con dueño botpress mediante el procedimiento del piloto. Comprobar también el inventario studyx-piloto-4375-pending.sql de seguimientos y llamadas. No exponer secretos, mensajes ni teléfonos en los informes.
4. Desplegar desde main en Sigma con la configuración de piloto actual, captura activa, DIRECT=false, STUDYX_WHATSAPP_PUBLIC_ENABLED=false, ofertas de silencio apagadas. Confirmar SHA en /api/health, challenge, firma válida sin eventos, rechazo de firma inválida y una sola ruta para el 4375. El workspaceId del selector es el UUID de la tabla, nunca el slug. Mantener los permisos piloto turn, message, media y el E.164 completo del participante.
5. Verificar que no haya dos consumidores ni otros despliegues activos en la base compartida. Confirmar que el 4375 sigue recibiendo por Botpress. No activar globalmente course-bonus-followups ni liberar filas retenidas.

## Thiago y Lucas · prueba acotada

El piloto afecta el número completo. Mientras esté activo sólo responde al participante autorizado. Reservar una ventana sin tráfico, con atención humana para ingresos ajenos. Si no se puede garantizar cobertura, posponer el corte. Registrar los mensajes recibidos durante la pausa y atenderlos manualmente. No se reproducen automáticamente.

1. Thiago vuelve a verificar el destino y la suscripción messages, las credenciales de retorno y el alcance de la modificación. Preferir una modificación sólo del 4375. No alterar la app global si afecta otros canales.
2. Con Lucas presente, pausar la automatización de Botpress para ese número. Lucas verifica trabajos y reservas y cambia la ruta de botpress a paused con la revisión actual. Thiago cambia el destino de Meta a https://studyx-agente-ventas-sigma.vercel.app/api/webhooks/whatsapp y verifica el destino efectivo. Con el selector de piloto validado Lucas activa STUDYX_WHATSAPP_DIRECT_ENABLED=true y pasa la ruta de paused a meta. Confirmar un único emisor.
3. Desde el 4497 enviar un Hola nuevo. Confirmar un ingreso, una respuesta, identificador de Meta y delivered o read. Probar ficha PDF, imagen y texto. Un 200 del webhook no demuestra entrega. No dejar el piloto como servicio público.
4. Para el recordatorio, revisar primero pendientes recientes, habilitar followup, verificar STUDYX_SILENCE_CALL_PHONE_NUMBER_ID, activar STUDYX_SILENCE_CALL_OFFERS_ENABLED y comprobar call-appointments cada minuto. Verificar una invitación a los 15 minutos sin marcar en ausencia de respuesta. Si la prueba se extiende, volver a Botpress hasta la próxima ventana.

## Lucas · pasar a público sólo después de aprobar la prueba

Detener nuevos ingresos durante el traspaso controlado, esperar a que terminen los procesos y revisar envíos y reservas pendientes. Pasar por paused, desactivar la respuesta y esperar a que salgan los consumidores anteriores, incluidos los de recuperación. Verificar de nuevo las dos consultas. Un consumidor del modo anterior puede retener trabajo del nuevo. Nunca mezclar versiones activas ni quitar la cuarentena en bloque.

En el mismo despliegue configurar STUDYX_WHATSAPP_PUBLIC_ENABLED=true y reemplazar el valor de STUDYX_WHATSAPP_PILOT_SCOPE_JSON por un objeto de este formato con los identificadores reales ya validados. Quitar participantPhoneE164. No usar comodines.

~~~json
{"mode":"public","workspaceId":"<UUID real>","wabaId":"<WABA>","phoneNumberId":"<ID Meta del 4375>","allowedEffects":["turn","message","media"]}
~~~

Este ejemplo sólo permite conversar y enviar material. Antes de habilitar ventas completas, validar cada integración con un destinatario controlado y autorizar sus efectos de forma explícita. Para el servicio comercial completo, la lista prevista es:

~~~json
["turn","message","media","followup","call","payment","enrollment","post_sale","projection"]
~~~

Verificar Xendra y consentimiento, retorno de voz a WhatsApp, Stripe y su webhook en el entorno correspondiente, alta en Central con los bonificados, bienvenida, proyección y barridos de recuperación. No habilitar cobros sin alta y postventa funcionales. Revisar pendientes históricos del programador de bonificaciones antes de programarlo. Conservar el límite de 24 horas para mensajes libres. La llamada a otra línea exige una reserva validada con evidencia explícita en ese chat. La prueba restringida sigue sin permitir llamar a terceros.

Reactivar DIRECT con una sola versión, mantener CAPTURE=true, devolver la ruta a meta y probar dos remitentes distintos con teléfono visible, uno con historial y uno nuevo. Verificar destinos, simultaneidad, mensajes cortos agrupados, materiales y recibos. Esta versión no da de alta identidades que sólo traen un nombre de usuario sin teléfono. Organizar atención humana para esos casos. No retirar todavía las credenciales de Botpress ni borrar botpress-agent/src, que sigue siendo una dependencia local del build.

## Regreso

Ante duplicados, destinatario equivocado, dos emisores o silencio sin explicación a los 60 segundos, suspender respuesta y ofertas, revisar llamados y envíos en curso, conciliar intentos inciertos y pasar la ruta a paused. Restaurar el callback anterior y messages, confirmar el destino real, devolver la ruta a botpress con revisión nueva y reactivar sólo esa automatización. Reponer el selector del piloto y PUBLIC=false con DIRECT=false. Mantener la migración. Nunca reenviar por timeout ni restablecer pagos, altas o chats. Ver studyx-piloto-4375.md para las funciones de cambio de propietario.
