# Invitación por WhatsApp tras 15 minutos de silencio

El seguimiento se evalúa cada minuto en la tarea de citas. Se habilita desde el minuto 15, medido desde el último envío aceptado de la respuesta de Emma. Si una interrupción demora la tarea hasta el minuto 30, el seguimiento vence para evitar envíos atrasados. Cada ejecución toma hasta 12 casos. Un mensaje del cliente o una respuesta posterior invalidan el turno anterior. El recordatorio no inicia otro recordatorio.

Se incluyen prospectos con conversación abierta, incluso si solo saludaron. Se excluyen bajas, preferencia por chat, rechazos, compra en curso o pagada, revisiones humanas, citas pendientes y llamadas activas. El silencio puede motivar la segunda invitación. Se mantienen dos como máximo. La aceptación de una invitación tiene su propio plazo de 15 minutos desde que se envía. El seguimiento no marca ni autoriza una llamada.

## Activación posterior por Lucas

1. Verificar que 20261207010001 corresponde al drenaje de la bandeja. Aplicar en orden las pendientes `20261207010002_whatsapp_pilot_isolation.sql` y `20261207010003_silence_call_offers.sql` antes del código. Los lectores de consentimiento necesitan la vista `agent_a_voice_offers` aunque el temporizador esté apagado. No aplicar el archivo 10001 de la rama ofer-llamada.
2. En el primer despliegue mantener `STUDYX_SILENCE_CALL_OFFERS_ENABLED=false`. Cargar `STUDYX_SILENCE_CALL_PHONE_NUMBER_ID` con el mismo identificador de Meta que `WHATSAPP_CLOUD_PHONE_NUMBER_ID` para el 4375. Verificar `BUSINESS_WORKSPACE_SLUG`, DeepSeek, `CRON_SECRET` y las credenciales de WhatsApp Cloud de ese entorno. El motor directo consume el prompt v127 del repositorio sin publicar por ADK.
3. Después de comprobar el primer intercambio directo, aislar también los seguimientos previos del participante. Revisar la vista de pendientes y los otros procesos que usan el mismo permiso antes de habilitar `followup` en `STUDYX_WHATSAPP_PILOT_SCOPE_JSON` junto a `turn`, `message` y, si corresponde, `media`. No agregar `call` para esta prueba. Verificar que el propietario sea Meta, que el identificador de participante esté completo y que la respuesta directa esté habilitada.
4. El cron existente `/api/cron/call-appointments` corre cada minuto. Activar `STUDYX_SILENCE_CALL_OFFERS_ENABLED=true` únicamente en la ventana coordinada. La activación alcanza turnos elegibles de los últimos 15 a 30 minutos. No agregar otro cron ni activar el barrido global de bonificaciones. Para detener nuevas invitaciones, volver a false, mantener vistas y conciliar envíos en curso.
5. Probar en un chat habilitado. Esperar una invitación breve tras el silencio, sin marcación. Repetir con una respuesta del cliente antes del plazo y comprobar que se cancela. Revisar aceptación del proveedor y recibo por separado. La apertura comercial de segunda o tercera respuesta se evalúa en el turno del modelo, independientemente del interruptor del temporizador.

## Comprobación de envíos

Esta consulta muestra el tiempo real entre el envío original y la aceptación del recordatorio por el proveedor, sin números ni texto de clientes. Un registro sin aceptación no demuestra entrega. El resultado no acredita lectura del cliente.

```sql
SELECT f.decision_id, src.submitted_at AS ultima_respuesta,
       f.offered_at AS invitacion_aceptada_por_proveedor,
       f.offered_at - src.submitted_at AS tiempo_transcurrido,
       outbox.state AS estado, f.stopped_at
FROM agent_a_silence_offers f
JOIN outbound_deliveries src ON src.id = f.source_delivery_id
LEFT JOIN outbound_deliveries outbox ON outbox.idempotency_key = 'silence-call:' || f.decision_id::text
  AND outbox.conversation_id=f.conversation_id
WHERE src.submitted_at >= now() - interval '24 hours'
ORDER BY src.submitted_at DESC;
```

Para comprobar invitaciones durante la conversación, contrastar la respuesta registrada con los mensajes aceptados del turno. Un texto generado por el modelo puede haber sido descartado antes del envío.

```sql
SELECT a.id, a.response_type, s.call_offer_count,
       count(*) AS partes, count(*) FILTER (WHERE d.state IN ('submitted','delivered')) AS partes_aceptadas,
       max(d.submitted_at) AS ultimo_envio
FROM agent_decisions a JOIN messages m ON m.in_reply_to=a.turn_id AND m.direction='outbound'
JOIN conversation_sales_context_states_v1 s ON s.conversation_id=m.conversation_id AND s.contact_id=m.contact_id
LEFT JOIN outbound_deliveries d ON d.message_id=m.id
WHERE a.created_at >= now() - interval '24 hours'
GROUP BY a.id,a.response_type,s.call_offer_count ORDER BY ultimo_envio DESC NULLS LAST;
```

El contador corresponde a toda la conversación. Para comprobar el texto de un turno concreto revisar el historial del canal propietario y los IDs de entrega. La invitación de segunda o tercera respuesta es una instrucción al modelo, no una garantía de envío.

Ante una respuesta ambigua del proveedor se conserva la reserva del cupo. No se reenvía, no se habilita consentimiento y se puede seguir por chat. Antes de resolver una reserva pendiente, contrastar el identificador del envío y la conversación en el canal de origen. La ausencia de respuesta del proveedor no demuestra que el mensaje haya fallado.
