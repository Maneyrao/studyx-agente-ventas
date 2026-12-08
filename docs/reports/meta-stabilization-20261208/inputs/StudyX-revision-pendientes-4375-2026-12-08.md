# StudyX · Estado de salida del 4375

Revisión del 8 de diciembre de 2026, a partir de las 18:16 de Argentina. Repositorio studyx-agente-ventas. Operación exclusivamente de lectura en Sigma y en los registros compartidos.

**Decisión recomendada.** Mantener la prueba supervisada. La apertura comercial sin supervisión todavía tiene bloqueos. No reproducir trabajos históricos ni pedir otro pago para diagnosticarlo.

## Qué versión está activa

El estado público de Sigma y main remoto coinciden en 7e8ae7d9. La rama codex/studyx-natural-sales-v219 tiene 64e1645, con el mismo contenido. Se conserva el arreglo de consultas de citas, brain v219 y prompt v130. No encontré la implementación del plan integral en ese código. El número opera por Meta revisión 3, sin reserva global ocupada ni incierta. Los cinco controles de disponibilidad pasaron, con alcance de configuración, brain, PostgreSQL, esquema y datos comerciales. No verifican el circuito completo de WhatsApp.

## Inventario de pendientes

| Prioridad y área | Evidencia o límite | Qué falta y cómo se acepta |
|---|---|---|
| P0 · Llamadas | Una completada y una solicitada sin intento de despacho, sin identificador del proveedor. El aviso de la segunda sí llegó. | Reanudar por recibo tardío o lectura y por entrega inmediata con una sola reserva. Probar a través del procesador real. No marcar solicitudes viejas. Expirar la reserva anterior con revisión individual y nueva autorización. |
| P0 · Disponibilidad | «Así es» fue rechazado en una pregunta de disponibilidad. Un mensaje posterior puede invalidar la orden. | Separar aceptación, disponibilidad y modificación del pedido. No duplicar por un «oki». Cancelar por negativa o cambio de destino. Probar número alternativo, llamadas por línea y ausencia de permiso. |
| P0 · Adjuntos | El único audio agotó intentos antes de formar lote. La huella de Meta y la del evento tienen distinta codificación y el mismo contenido. Problema reproducido con audio y PNG sintéticos en la auditoría previa. | Verificar 32 bytes tras decodificación segura y aislar fallos. Probar un texto posterior al audio. El riesgo de que bloquee el siguiente mensaje no se observó en vivo. |
| P0 · Recuperación | Dos trabajos agotados y doce retenidos. Uno de los agotados comparte un lote respondido. Los retenidos tuvieron mensajes posteriores. | No reenviar en bloque. Correlacionar por lote y efecto, liberar reservas obsoletas y proteger opt-out. La reparación manual de un lote agotado no reactiva por sí sola el trabajo de WhatsApp. No sirve para un audio sin lote. |
| P0 · Contactos históricos | No hay prueba real suficiente de retorno de todos los contactos. Un teléfono preexistente sin vínculo comprobado puede quedar retenido. | Detectar colisiones, probar retorno y vínculo verificado, aislar identidades sin evidencia. No fusionar contactos sólo por teléfono. |
| P1 · Diferidos | Ningún envío diferido y ningún rechazo tardío comprobado en la muestra anterior. El código admite perder un recibo anterior al registro del intento. | Reconciliar el intento exacto al guardar y recuperar. Propagar el rechazo final al originador. No repetir resultados inciertos. |
| P1 · Compra completa | Un único pago de prueba reservado con promoción. Sin acreditación, trabajo de alta ni aviso. | Con una prueba nueva y aislada verificar pago, matrícula del curso y bonificados, y aviso entregado. Repetir el evento sin repetir efectos. Este caso no demuestra que Central haya fallado. |
| P1 · Venta y materiales | Evidencia previa de dos pares PDF/imagen y una parte con link entregados. | Probar interrupción tras el PDF, reenvío, cambio de curso o plan y aceptación anterior al recibo. Evitar confirmar acciones no ejecutadas. |
| P1 · Agenda y seguimiento | No hubo cita de chat registrada en la muestra. El programador de promociones no figura en vercel.json. | Confirmar programación externa e interruptores en Sigma. Probar recordatorio, respuesta, silencio, vencimiento, baja, posllamada y resumen explícito. No activar filas antiguas. |
| P1 · Sheets y memoria | Dos filas de leads pendientes sin intento, ocho candidatos pendientes de proyección y seis descartados por reinicio solicitado. | Restaurar los impulsos posteriores al turno y medir antigüedad. Proyección de candidatos, vectores e historial son distintos. No reactivar descartados ni deducir pérdida de memoria sólo de la cola. |
| P1 · Anuncios | Ninguna referencia publicitaria ni respuesta citada en las 79 entradas. La ruta directa no extrae las dos UTM desde la URL como Botpress. | Validar anuncio, campaña, primer y último contacto hasta Sheets antes de escalar tráfico pago. |
| P1 · Diagnóstico | 53 entregas con estado auxiliar started, 65 trabajos completos sin decision_id y una salida reservada sin intento. | Corregir correlación y motivos, preservar evidencia terminal e instrumentar tiempos. Revisar aceptados sin acuse aplicado y diagnóstico de Central orientado al proveedor vigente. |
| P2 · Experiencia | El informe anterior midió mediana 15,8 s y percentil 90 de 56,5 s en 33 turnos, incluyendo incidentes. | Separar cola, modelo, reparación, envío y recibo. Verificar señal a cinco segundos, cancelación y pausas. Evaluar naturalidad e iniciativa con conversación real. |
| P2 · Alcance adicional | No está acreditado el soporte pleno de remitente sin teléfono, respuestas interactivas y nuevos formatos multimedia. | Definir soporte por formato, retención segura y evidencia para cada ampliación. Nunca inferir autorización de una reacción. |

## Qué se ejecutó en esta revisión

- TypeScript sin errores. Selección de 2.701 unitarias aprobadas y 7 casos declarados pendientes de contrato multimensaje. Que estén pendientes no significa que las siete funciones estén rotas.
- Integración en PostgreSQL local descartable. Primera pasada de 549 casos con 540 aprobados, 2 fallidos y 7 omitidos. Se reprodujeron los dos fallos de seguimiento en otra copia del mismo esquema inicial. Había una fila sintética pendiente del día anterior. Al apartarla únicamente en la copia descartable, pasaron los 27 casos de ese archivo. Las 7 omitidas pasaron en la base especial de vista previa. Los 549 casos seleccionados tuvieron una ejecución aprobada, sin una corrida única completamente verde.
- La prueba de llamada en whatsapp-direct-turn.test.ts invoca el reanudador manualmente. El procesador de producción en run-whatsapp-direct-job.ts confirma el recibo y termina. Este ejemplo explica por qué la batería puede pasar sin acreditar la llamada real.
- Las dos bases de revisión y la de vista previa fueron retiradas después de probar. No se alteró el repositorio, los chats ni la operación comercial. Sin nuevas llamadas, cobros, altas o campañas de IA.
- Muestra del canal desde el 7 de diciembre a las 00:00 UTC. 78 textos de dos remitentes y un audio. Última entrada observada a las 16:19 del día 8, hora argentina. No hay muestra suficiente para extrapolar al tráfico de campañas.
- Sin acceso al proyecto privado de Lucas en el equipo de Vercel conectado. Falta corroborar variables efectivas, ejecución externa de tareas, trazas del proveedor y resultados en dispositivos. No se verificó toda la infraestructura de terceros ni se hizo una compra.
- Material público de Sigma. Se compararon por SHA-256 57 imágenes, 57 fichas y 28 programas con la copia local. Coincidieron los 142. Dos PDF grandes necesitaron una segunda descarga para completar la comprobación. La disponibilidad HTTP no certifica la recepción en WhatsApp.

## Secuencia de salida

1. Corregir primero el disparo de llamada, consentimiento, aislamiento de medios y recuperación por trabajo. Cubrir los pasos reales que hoy omiten las pruebas.
2. Verificar continuidad de usuarios y el tratamiento de entrega de cada efecto, desde el anuncio hasta la venta, matrícula y aviso. Reponer medición y tareas posteriores sin reactivar históricos.
3. Lucas confirma el despliegue y la configuración privada. Abrir únicamente las correcciones nuevas al participante autorizado, sin cerrar la ruta pública de los demás. La prueba final requiere una llamada nueva y una compra de prueba acreditada con paquete y recepción real de accesos.
