# StudyX · Verificación de pagos y llamadas

## Alta pendiente

Usar el identificador de pago vigente que figura en la reserva pagada, nunca el teléfono ni el primer enlace. Consultar en Sigma con la credencial del servidor en la cabecera de autorización.

```sh
base=https://studyx-agente-ventas-sigma.vercel.app
url="$base/api/cron/central-carga-enrollment?payment_id=${PAYMENT_ID:?}"
curl -fsS -H "Authorization: Bearer ${CRON_SECRET:?}" "$url&probe=true"
```

Comprobar entorno, autorización vigente para altas de prueba, fecha mínima, alumno y bonificados. Si Central ya registró el alta, conciliar con su constancia. Si no existe y el trabajo está pendiente, ejecutar una vez el proceso acotado que puede enviar las notificaciones de postventa.

```sh
curl -fsS -H "Authorization: Bearer ${CRON_SECRET:?}" "$url"
```

Verificar el trabajo completado, el curso y cada bonificado activos o ya inscriptos, y la entrega de los accesos. Si venció la autorización temporal, no cambiar el pago a real ni reactivar tareas fallidas a ciegas.

## Stripe de prueba

En Workbench abrir el intento de entrega de checkout.session.completed hacia Sigma en /api/webhooks/payments/stripe/sandbox. Revisar código HTTP y respuesta. Si responde SIGNATURE_INVALID, comparar STRIPE_SANDBOX_WEBHOOK_SECRET de producción con el secreto de ese destino de prueba. Cada destino tiene su propia firma. Actualizar si difiere y volver a desplegar. Si responde 500, revisar el error de ejecución y los permisos de la base. Si responde 200, comprobar el resultado y la reserva asociada. Reenviar sólo el evento correspondiente al pago vigente y confirmar una sola alta. No reenviar compras de pruebas anteriores.

Si Stripe confirma el cobro de prueba y el destino no lo procesó, un operador con DATABASE_URL y STRIPE_SECRET_KEY de prueba puede recuperar una reserva exacta tras descartar reembolso o disputa. El comando consulta Stripe, valida los identificadores y registra la compra en la cola normal. No ejecutarlo para un pago ya conciliado.

```sh
node_modules/.bin/tsx scripts/recover-stripe-sandbox.mts "$EVENT_ID" "$PAYMENT_ID" "$CONTACT_ID" --apply
```

## Retell y Xendra

1. Comparar la versión publicada el 9 de diciembre con una llamada corta de noviembre. Revisar Voicemail Detection, Hang up if reaching voicemail e IVR Hangup por separado. Escuchar el saludo y comparar el motivo del corte antes de cambiar una opción. Probar con buzón y con una persona.
2. Revisar el audio y las llamadas a herramientas de la conversación iniciada a las 14:53 de Argentina. Confirmar que llegaron call_ended y call_analyzed a Xendra y luego a StudyX. Si faltan, investigar los intentos de entrega antes de repetir eventos.
3. Después de desplegar el backend, agregar catalogo al campo tipo de enviar_material en Retell y en cualquier validación intermedia. Para una lista solicitada o aceptada enviar `{"tipo":"catalogo"}` sin curso. Para el programa de un curso conservar temario. Si pidió una página específica, aclarar que el catálogo se envía como lista. No leer la lista completa por teléfono.
4. Esperar la respuesta de la herramienta. En enviar_link_pago usar ok y pago.enviado, en enviar_material usar ok y material.enviado. Confirmar el canal informado. No confundir envío, recepción y pago. Ante demora sin respuesta, reconocer que falta verificar y no negar un envío previo. No repetir un enlace desactualizado. Si cambia el paquete, indicar cuál es el vigente.
5. Tras el aviso de pago usar verificar_pago. Sólo pagado permite confirmar la compra. Si sigue pendiente, no pedir otro pago ni afirmar que el banco lo rechazó. Probar con un envío exitoso, una respuesta tardía, un error de material y un cambio de paquete.

## Recuperación automática de llamadas

Antes del despliegue aplicar la migración `20261209010003_retell_recovery.sql` en la base de Sigma. Las consultas de seguimiento y de llamadas activas usan esas columnas incluso sin clave. Verificar que el entorno tenga `BUSINESS_WORKSPACE_SLUG`, `CRON_SECRET` y una credencial de la cuenta que contiene las llamadas. Si `RETELL_API_KEY` ya permite [Get Call](https://docs.retellai.com/api-references/get-call), alcanza. Con Xendra se puede configurar `RETELL_RECOVERY_API_KEY` por separado en Vercel. No compartir la clave por chat.

Verificar tras desplegar que Vercel programó `/api/cron/retell-recovery` cada dos minutos. Sin clave responde `enabled: false`. Con clave revisar el evento `calls.retell_recovery` y los contadores. Un 401 o 403 requiere revisar acceso, un 404 requiere confirmar la cuenta y el identificador. El proceso consulta hasta seis llamadas por ejecución, nunca vuelve a marcar. Respeta el cierre real y busca el análisis faltante durante 15 minutos desde el registro del cierre. Si pasaron más de 15 minutos desde el fin real, hubo otro mensaje del cliente o una nueva llamada, se evita el seguimiento tardío. Este plazo es independiente del recordatorio comercial por silencio.

Para el caso de las 14:53 buscar `call_18ee8c46a0c83d932d27a25b1ca` y comparar la hora de fin y el motivo con StudyX. No reenviar eventos manualmente si ya quedaron registrados. La recuperación no modifica la detección de buzón ni corta una llamada en curso.
