# Emma: personalidad e incidencias comerciales

La base aprobada por Gabi es la voz v123 con brain v215. El candidato conserva esa base y las decisiones autorizadas de v134. El contenido añadido en datos obliga a nombrar el canónico **v135**: explica `reconfirmation_required`, repetir el valor nuevo, pedir confirmación antes del link y conservar el anterior si el cliente lo prefiere. No se añadieron reglas de estilo en backend.

## Comparación de personalidad

| Referencia | Conservado o diferencia verificable |
|---|---|
| v123, `0b6445c` | Asesora breve y contextual; asesora antes de cerrar; llamada complementaria, nunca temprana salvo duda/comparación compleja o escalón 4. El hash protegido de voz sigue verificándose. |
| v132, `e9e0602` | Añadió proactividad contextual de llamada. Se documenta para entender la decisión posterior. |
| v133, `41d4fdb` | Retiró `invitationOpportunity` y `opening_call_opportunity`. Volvió a pedido del cliente o escalón tardío; primero responde, evita halagos/repetición y mantiene identidad virtual honesta. |
| v134, `d3078f9` | Conserva retirada v133; nombre de pila para llamar, disponibilidad actual, correo escrito para pagar, certificado, soporte y canales correctos. Lunes sólo como referencia de inicio autorizada, sin vencimiento de promociones. |
| Consolidada v135 | Añade únicamente la guía necesaria de reconfirmación pendiente recuperada del worker de contacto; preserva lo anterior. Brain unifica los contratos de soporte y Zelle. |

Hay tensión con AGENTS del 02-dic sobre proactividad. Architect contrastó la transcripción local `informes/Transcripcion-Hammer-7-8.txt`: audio 8, líneas 499–515, permite ofrecer llamada por dificultad/desconfianza y pide nombre/disponibilidad; no revoca la retirada explícita de v133 ni exige invitación temprana. Se conserva esa decisión. El mismo audio exige correo escrito al alta (511–515), nombre para certificado (518–523), reconfirmación (530–533) y asistencia sin venta al alumno con un problema (16:47–17:14).

El hash de voz detecta alteraciones del texto protegido; no demuestra equivalencia conductual del prompt completo ni naturalidad del modelo. La comparación offline de tres guardas tampoco la demuestra. La aceptación conversacional con modelo real y las 32 charlas sigue pendiente, expresamente separada de los efectos operativos verificados.

## Las 14 incidencias

| # | Incidencia | Estado honesto del candidato | Evidencia / dependencia |
|---|---|---|---|
| 1 | Stripe live/configuración | Pendiente externa | Tres planes preservados. Lucas debe validar modo, USD, montos, webhook, referencia y fin de 6/12 cuotas; no se ejecutó cobro. |
| 2 | Llamadas por silencio naturales/distintas | Implementación preservada; conducta pendiente | Compositor existente y tests; flags reales requieren revisión de Lucas. No se demuestra variación con stub. |
| 3 | Identidad humana | Guía de prompt; conducta pendiente | Emma es asesora virtual honesta. Sin nuevo validador de estilo backend. |
| 4 | Promesas de llamada futura | Respaldo factual implementado | Guardas de promesas/agenda; disponibilidad y consentimiento conservados. Citas automáticas deben seguir apagadas. |
| 5 | Canal oficial incorrecto | Código corregido; variable externa pendiente | Asesores +1 786 916 4378 / +1 786 707 6819; asistencia +1 866 217 7282. Lucas corrige POST_SALE_OFFICIAL_WHATSAPP. |
| 6 | Corrección brusca de datos | Prompt y reconfirmación operativa | A5 conserva valor confirmado hasta una respuesta posterior con evidencia de entrega; naturalidad pendiente. |
| 7 | Oferta USD 25 ajena | Guía/factos; conducta pendiente | Emma no la gestiona; reconoce mejor condición de asesor oficial sin inventar ni conceder descuentos. Total propio USD 360 intacto. |
| 8 | Halagos/relleno | Guía de prompt; conducta pendiente | Base v123 conservada; no se añadió detector de estilo runtime. |
| 9 | Repeticiones | Memoria/instrucción preservadas; conducta pendiente | already_said y continuidad durables; no se confunde prueba de persistencia con aceptación conversacional. |
| 10 | No responder primero duración/precio | Guía y hechos; conducta pendiente | Datos canónicos y prompt; pruebas de texto no bastan para declararlo resuelto. |
| 11 | Duración de curso equivocada | Guardia factual integrada de PR7 | commercial-truth-guard usa duración por oferta nombrada. Limitación existente: oraciones sin curso usan unión de hechos. |
| 12 | Venta a alumno con incidencia | Estado y gates persistentes implementados | Hold con evidencia validada, cierre posterior o operador auditado, bloqueo de efectos comerciales y seguimientos; acceso/postventa siguen funcionando. Orienta al canal de asistencia sin afirmar traslado ni notificación. La alerta por hold vencido es una obligación operativa separada. |
| 13 | Respuesta automática comercial | Detector y rutas integrados de PR7 | Detección conservadora del lote; no convierte autorespuesta en intención comercial. |
| 14 | Solicitar apellido/correo antes de llamar | Corregido en A/B/voz/Sheets | Nombre de pila como único dato personal solicitado; teléfono verificado del chat, consentimiento/disponibilidad y destino alternativo explícito. Sin llamada real a proveedor. |

Bonificaciones, máximo tres, motivos del turno, afinidad, paquete y cambios de curso se preservan. Soporte abierto bloquea vender, no entregar acceso ya verificado. Comprobante Zelle sólo registra aviso/evidencia: jamás paga ni habilita alta.
