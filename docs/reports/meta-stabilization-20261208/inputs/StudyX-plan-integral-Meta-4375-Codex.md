# StudyX · Plan integral de WhatsApp directo para Codex CLI

Preparado el 8 de diciembre de 2026 para la prueba del 9 de diciembre. Reemplaza el plan de seis fases. Documento de trabajo, sin cambios aplicados al producto.

## Qué significa llegar a mañana

El objetivo de hoy es entregar código revisado, pruebas reproducibles, diagnóstico de sólo lectura, procedimiento de activación y reversión por bloque. Mañana se verifica el recorrido con el número comercial 4375 y un participante autorizado terminado en 4497. Tener código preparado y tener una llamada o matrícula confirmada en producción son hitos distintos.

| Entrega | Qué debe quedar preparado | Qué impide abrirla |
|---|---|---|
| A · Atención y llamada | Recuperación por recibo, consentimiento, texto tras audio fallido, identidad, reintentos y evidencia | Llamada ausente o duplicada, contacto equivocado, un mensaje bloquea los posteriores, efecto sin autorización |
| B · Venta completa | Entregas diferidas, materiales, bonificaciones, link, voz, pago, alta y postventa | Paquete inconsistente, enlace incorrecto, duplicación de pago o matrícula, aviso perdido sin diagnóstico |
| C · Operación | Memoria, anuncios, Sheets, agenda, silencio, programación, tiempos y alertas | Pérdida de atribución o continuidad sin identificar, seguimientos fuera de permiso, acumulación sin recuperación |
| D · Ampliaciones | Identidad sin teléfono, formatos nuevos o funciones sin equivalente | Requieren contrato propio si cambian identidad, datos o alcance. Dejarlas aisladas de A–C |

No declarar paridad completa si un recorrido carece de evidencia. Si falta tiempo, entregar cada bloque que pase sus controles e identificar el pendiente exacto. Para probar sólo atención no hay que activar campañas, cobros ni reintentos históricos.

## Encargo para Codex CLI

Al recibir autorización para implementar, trabajá en studyx-agente-ventas. La copia revisada está en /Users/tmaneyro22/Documents/AGENTE IA/studyx-piloto-4375. Leé AGENTS.md completo y las reglas del repositorio que correspondan. Actualizá referencias, comprobá la salud de Sigma y contrastá contenido y ancestros, porque Lucas suele desplegar mediante un merge con otro SHA. La referencia auditada es 7e8ae7d9, de contenido equivalente a 64e1645. Conservá cualquier cambio posterior compatible. Trabajá en una rama codex/meta-integracion-4375 desde el main vigente, con copias de trabajo independientes si hay ediciones concurrentes. No cambiar de rama en un directorio ocupado.

Usá el diseño de sistemas y los patrones de backend Node disponibles para revisar límites de responsabilidad, y las prácticas de PostgreSQL para bloqueos, consultas y permisos. Usá los agentes ya configurados. El coordinador integra y es el único dueño del ensamblado del trabajador y las migraciones. Explorer traza dependencias y verifica referencias a bajo costo. Worker implementa bloques en archivos separados. Architect revisa el diseño inicial, bloqueos repetidos y la entrega. Researcher sólo para dudas concretas de contratos externos con documentación primaria. No pasar secretos ni historiales a esos agentes. Si hay tres plazas auxiliares, ejecutar como máximo dos implementaciones simultáneas y reservar una para revisión. Un solo responsable por archivo, pruebas y base descartable por rama.

Trabajá hasta completar el alcance local sin pedir decisiones rutinarias. Si una dependencia externa falta, terminá lo independiente y dejá instrucciones exactas. Sin cambios de producción, tráfico a personas, reenvíos históricos, llamadas, compras, altas, cambios de Meta, credenciales o despliegues en esta fase. Preparar commits independientes. Publicar la rama sólo si el encargo de ejecución lo autoriza. No hacer merge a main. No modificar el prompt v130, brain v219 ni las reglas comerciales durante la reparación de transporte. No sustituir Botpress por otro intermediario nuevo. Seguir utilizando la base y los trabajadores existentes.

## Evidencia inicial que hay que conservar

- En el corte de la auditoría había 79 entradas, 33 turnos respondidos y 53 partes entregadas o leídas. Las 12 entradas retenidas compartían cinco lotes con mensajes posteriores. No contarlas como 12 clientes sin respuesta. Hubo dos trabajos agotados, uno asociado a un lote respondido y otro de audio sin lote.
- De dos llamadas, una terminó y la otra quedó solicitada sin intento después de que Meta confirmó la entrega. El commit 2a7e881 retiró la continuación del recibo. El test previo llamaba al auxiliar manualmente.
- El audio real tenía la misma huella de 32 bytes expresada en hexadecimal y base64. La comparación literal falla en OGG y PNG sintéticos. El audio agotado aún cumplía el filtro de agrupación. No se demostró un bloqueo posterior real de ese chat.
- Dos pares PDF e imagen y un enlace Stripe entregados. Una promoción directa aceptada y asociada al pago. Estos datos no demuestran un alta. Cero rechazos tardíos y ningún envío diferido identificado en la muestra. Comprobar estos últimos en laboratorio.
- Dos filas de leads pendientes sin intento. Ocho trabajos de proyección de memoria pendientes y seis descartados por reinicio solicitado. No confundir memoria semántica, historial y estado comercial. No reactivar lo descartado.
- Las instrucciones históricas de migración mencionan Botpress activo y versiones antiguas. Son referencias de diseño, no un procedimiento actual de activación.

## Orden y responsables

Primera ola, el coordinador prepara 0 y los puntos comunes de 1, un worker reproduce medios e ingreso y otro reproduce la llamada. Segunda ola, integrar el consumidor de recibos una sola vez y usarlo para llamadas y diferidos. En paralelo, resolver identidad, atribución y recuperación. Tercera ola, validar consumidores comerciales, tareas posteriores y rendimiento. Cerrar con revisión independiente, compilación limpia y ensayo de reversión. No esperar a Lucas para preparar ninguna de estas tareas locales.

### 0. Entorno reproducible y trazabilidad

- Inventariar los handlers, acciones y disparadores de Botpress y mapear cada entrada, decisión, ejecución, prueba de entrega, reintento, recuperación y alerta a su equivalente directo. Incluir acciones sin uso antes de decidir portarlas. Clasificar en equivalente, diferencia intencional, defecto reproducido, riesgo o sin evidencia. Registrar el SHA, fuente y prueba correspondiente.
- Actualizar las instrucciones de Sigma y preparar una comprobación local de configuración por función. Mostrar presencia, coherencia, propietario, revisión y estado de cada interruptor, nunca valores privados. Comprobar base, rol, migraciones, modelo y modo sin planificador, Meta, archivos públicos, audio, imagen, llamadas, agenda, Stripe, Central, postventa y Sheets.
- Corregir el falso negativo de identidad de la base local en Docker de run-whatsapp-pilot-local.mjs. Exigir destino local explícito, base descartable identificada por nombre y marca única, aislamiento de red y credenciales de prueba. No permitir rangos privados genéricos ni relajar la protección contra producción. Ensayar migraciones desde cero y desde el esquema anterior.
- Instrumentar la cadena captura, lote, turno, decisión, partes, intento de Meta, recibo y efecto. Propagar decision_id cuando exista, causa de retención y estado final. Registrar códigos sin contenido, tokens ni datos personales. Determinar la semántica de physical_send_state antes de tocarla. Una entrega confirmada nunca se reenvía por una señal auxiliar.
- Preparar consultas de sólo lectura por cuenta, número, revisión y rango de fechas. Contar turnos únicos, entradas sin lote, lotes reemplazados, reservas vencidas sin evidencia, entregas parciales, trabajos sin motivo, llamadas bloqueadas y edad de colas. Separar casos antiguos de regresiones nuevas.

### 1. Recibos, recuperación y propiedad

Fuentes principales en run-whatsapp-direct-job.ts, drain-whatsapp-inbox.ts, whatsapp-direct-delivery.ts, whatsapp-owned-outbound.ts, whatsapp-direct-call-dispatch.ts y decision.service.ts.

- Mantener firma y registro duradero antes del acuse HTTP, aislamiento por cuenta y número, propietario y revisión, límites de tiempo y exclusión entre trabajadores. Probar webhook repetido, lote mixto, evento desconocido, duplicados entre proveedores y captura mientras se pausa o cambia de dueño.
- Usar el mismo punto de continuación para evidencia inmediata, posterior o recuperada. Vincular mensaje, intento, destino, cuenta, decisión y operación. La evidencia histórica puede registrarse sin dar permiso para ejecutar efectos de la ruta anterior. No reutilizar sin adaptar el control que sólo acepta eventos de mensaje.
- Aceptación de Meta, entrega, lectura, rechazo e incertidumbre tienen consecuencias distintas. Una lectura confirma entrega. No degradar una entrega por eventos viejos. Reconciliar un recibo temprano tras guardar el intento y también al recuperar un resultado guardado. Cubrir interrupciones antes y después del envío y entre escrituras. Usar reserva única y clave lógica existente.
- Si un envío es incierto, averiguar el resultado antes de repetir. Si no hay consulta fiable, retener y alertar. Reintentar únicamente errores recuperables confirmados con espera acotada y autorización vigente. Registrar el rechazo final en el proceso originador. No convertir ausencia de recibo en permiso para reenviar.
- Separar espera normal, reemplazo por un mensaje nuevo, cuarentena, fallo transitorio y fallo definitivo. Un texto nuevo puede invalidar un borrador sin cancelar automáticamente un acuerdo. Liberar reservas sustituidas sólo con evidencia suficiente. Comprobar que una cola ocupada no monopolice la línea ni bloquee otro contacto.
- Contrastar la recuperación de rechazo comercial. En run-agent-a-turn.ts el motor vuelve a recibir recovery_feedback con Botpress. whatsapp-direct-turn-ports.ts arranca con trace_id y deja vacío el creador de workflows. Reproducir rechazo seguido de recuperación y verificar si el nuevo turno conoce las alternativas autorizadas. Si se pierde, persistir sólo la información estructurada indispensable ligada a lote, turno y versión. Revalidarla, descartar la obsoleta y no crear otra llamada al modelo si ya hay decisión firme.

### 2. Llamadas inmediatas, agenda y voz

- Reproducir el fallo por el recorrido real de ingreso y estados. Una vez entregadas o leídas todas las partes correspondientes, reanudar la reserva exacta. Revalidar autorización, línea, contacto, destino, permisos, ruta, hora y ausencia de otra llamada. No invocar manualmente el auxiliar en la prueba de aceptación.
- Diferenciar aceptar hablar, confirmar disponibilidad y pedir llamar inmediatamente. «Así es» tras la pregunta de disponibilidad puede confirmar. «Sí» a otro tema no. «Oki» después de confirmar no crea otra llamada. Si entró un mensaje posterior pendiente de interpretar, esperar su resolución antes de marcar. Negativa, aplazamiento o cambio de destino detienen la orden anterior. Ante ambigüedad no marcar.
- Llamadas por línea telefónica. Conservar el destino alternativo validado únicamente para la llamada. Verificar Argentina y EE. UU., número incompleto, repetición del turno, cambio posterior, rechazo, opt-out, buzón y reintento autorizado.
- Definir vigencia breve de una solicitud inmediata y distinguirla del vencimiento de 15 minutos posterior a aceptación por el proveedor. Preparar revisión previa de reservas antiguas con salida de sólo lectura. Excluirlas del arranque. Para las vencidas sin intento ni incertidumbre, preparar cierre acotado con motivo y liberación del bloqueo. Nunca marcar retroactivamente.
- Probar oferta contextual con duda persistente e invitaciones previas. Conservar preferencias, tope, motivo nuevo y datos faltantes. Para reinicios explícitos de prueba, respetar un límite de memoria sin alterar el historial financiero ni volver a abrir la oferta inicial en cada sesión normal.
- B y A deben compartir curso, plan, paquete, destino y acuerdo vigentes. Probar cambio de curso en voz, link fallido, evento duplicado y fin de llamada retrasado. No asumir que una nota equivale a una compra. Resumen de pack por chat sólo si B registró la promesa explícita. Si falta un campo de Xendra, dejar contrato mínimo y ejemplo sintético para Lucas sin cambiar unilateralmente su agente.

### 3. Adjuntos, ráfagas e identificación

- Corregir whatsapp-direct-media.ts y el normalizador. Decodificar ambos formatos válidos de SHA-256 de forma estricta, exigir 32 bytes y verificar contra el archivo. Mantener origen, identidad, longitud, tipo y firma. Verificar formatos mixtos, archivo alterado, recurso vencido, tipo incorrecto, proveedor sin saldo y caída del transcriptor. Comprobar orden Groq/Gemini y sus ajustes efectivos sin exponer claves.
- Excluir de la agrupación adjuntos agotados, inválidos o en cuarentena. No perder texto, referencias o bajas de la misma ráfaga. Conservar la descripción escrita de una imagen si existe y está autorizada. Ante un fallo definitivo permitir continuar y pedir reenvío sólo si el adjunto sigue siendo necesario. No reprocesar audios anteriores en producción.
- Comprobar texto, cita a mensaje, botón, lista, reacción, sticker, documento, video, encabezado de imagen y evento no soportado. Hoy varios tipos terminan en marcadores genéricos. Mantener los casos no soportados aislados. No interpretar una reacción o título como consentimiento de llamada, pago o promoción. Tratar videos de testimonios como capacidad aparte si no hay contrato de salida.
- Preparar informe de continuidad para contactos históricos. La resolución puede detenerse si ya existe el teléfono y falta una identidad verificada. Probar contacto nuevo, contacto anterior ya vinculado, colisión con otro negocio y chat abierto en otro hilo. Usar whatsapp_identity_bind_legacy únicamente con pruebas de cuenta, integración, hilo y remitente. Preparar simulación de vínculos y lista de excepciones, nunca fusionar sólo por teléfono.
- Para remitentes sin teléfono verificable, documentar la limitación de contacts.phone, medir y clasificar casos retenidos. Diseñar en aislamiento una opción de identidad por identificador de negocio con permisos mínimos, cambio de esquema y reversión. No inventar números ni habilitar llamada o alta sin datos exigidos. No mezclar esta ampliación con el arreglo urgente.

### 4. Agenda, posllamada, venta y matrícula

- Probar todos los emisores diferidos mediante el selector real de canal. Cubrir citas de voz, seguimiento de chat, oferta por silencio, posllamada, promoción, link de voz, confirmación de pago y acceso. Si un contacto sólo tiene historial Botpress y no hay ruta verificada, emitir motivo accionable y evitar salida por el proveedor equivocado.
- Confirmar fecha, zona horaria, revisión, cancelación, cambio de tema, vencimiento y ventana desde el último WhatsApp entrante. Sin plantilla, respetar el límite operativo acordado de 24 horas. Una cita de voz pide confirmación actual en el mismo chat. Silencio o preferencia por chat jamás autorizan marcar. La agenda de chat no llama. No activar por defecto ofertas de silencio. Verificar el plazo de 15 minutos y la revalidación antes de enviar.
- Separar recordatorio reservado, aceptado, entregado y rechazado. Evitar que una reserva sola cuente como invitación entregada. Conservar la voz de Emma y reusar una narrativa válida en reintentos, salvo cambios de contexto. No duplicar al competir recordatorio, conversación activa y seguimiento.
- Materiales en el orden PDF, imagen, explicación. Registrar las partes de manera independiente. Probar falta de recurso, rechazo de una pieza, respuesta intermedia, cambio de curso y pedido explícito de reenvío. Reanudar sólo lo que falte y siga autorizado. Comprobar catálogo público y coincidencia de códigos y archivos del despliegue.
- Bonificación directa. Probar aceptación anterior al recibo, dos respuestas rápidas, reemplazo de un curso, cambio del curso pago y reenvío del link. Si la aceptación se pierde, vincularla a oferta, versión, ciclo y curso, y revalidar antes de aplicarla. Preservar límite de tres adicionales, negociación previa, precio y paquete. Consultar un medio de pago no agrega un curso.
- Checkout. Verificar captura y corrección de datos, cambio de plan, fallo de envío y reenvío. Mantener identidad del pago vigente y no crear enlaces simultáneamente cobrables. Probar webhook Stripe firmado simulado, pago pendiente, aprobado, duplicado, vencido y fuera de orden. Diferenciar prueba y real, sin cobros.
- Central y postventa. Probar alta completa y parcial, alumno existente, bonificados y caída entre matrícula y aviso. Un aviso fallido sólo recupera la notificación. No repetir alta, pago o contraseña. Confirmar sólo cursos verificados. Revisar permisos, entorno y vigencias, sin ampliarlas ni habilitar altas históricas. Mantener el formato autorizado de acceso.
- Verificar los cambios compartidos con Telegram y la ruta antigua inactiva. Si aparece un problema propio de Xendra o Central, preparar el cambio compatible de nuestro lado, adjuntar trazas saneadas y precisar el contrato externo que falta.

### 5. Datos, campañas y memoria

- Reponer las tareas posteriores al turno. En Botpress, flushLeadProjection.ts impulsaba tanto Sheets como memory-maintenance. El camino directo debe dar una oportunidad acotada a ambos sin alargar la respuesta, sin depender del otro y sin lanzar un barrido global por cada burbuja. Reusar servicios internos, colas, límites, exclusiones y respaldo diario.
- Separar en el diagnóstico historial, perfil, memorias seleccionadas, proyección de candidatos y generación de vectores. Medir antigüedad y reintentos de cada uno. La proyección de candidatos ocurre en reconciliación y no equivale a generar vectores. No revivir trabajos descartados por el reinicio de prueba.
- Restaurar la lectura de utm_campaign y utm_content desde source_url, que realizaba whatsapp.channel.ts y consume projection.service.ts. Preservar campos nativos, origen de anuncio, ctwa_clid, primer y último contacto y citas a mensajes. Comprobar formatos reales de Meta, URL inválida y campaña sin parámetros. No inventar datos de etiquetas exclusivas de Botpress. Validar el resultado hasta la fila simulada de Sheets.
- Inventariar los seguimientos comerciales pendientes por canal, revisión, antigüedad y tipo. No confundirlos con la entrega del bono directo. Confirmar si existe programador externo de course-bonus-followups. Preparar una única ejecución restringida a Meta vigente, con simulación previa, sin activar filas antiguas ni lanzar eventos a Botpress.

### 6. Diagnóstico, seguridad y rendimiento

- Conservar /api/health como prueba básica de vida. Preparar una verificación de disponibilidad del canal que reuse los requisitos reales del ejecutor, incluido AGENT_A_PLANNERLESS_V2, permisos de la base, aplicación, número, modo, alcance y propiedad. No mostrar errores internos o credenciales en endpoints públicos. Distinguir requisito bloqueante de capacidad opcional. El diagnóstico de Central hoy consulta Botpress. Adaptarlo al proveedor efectivo y conservar compatibilidad para el anterior.
- Cubrir el hueco entre whatsapp-recovery, que toma trabajos de entrada, y list_stale_outbound_deliveries, que no selecciona submitted. Buscar acuses persistidos sin aplicar, de forma limitada y por identidad exacta. Sólo reconstruir evidencia y continuar operaciones autorizadas. Un envío aceptado sin prueba de fallo no se repite. Alertar por antigüedad si no llega evidencia.
- Reponer métricas del turno donde el adaptador directo deja emitTimings vacío. Medir recepción, cola, fin de ráfaga, inicio de escritura, contexto, modelo, reparación, confirmación de decisión, aceptación y entrega de cada parte, despacho y aceptación de llamada. Usar identificación técnica trazable sin exponer textos. Comparar mediana y percentiles por versión, separando recuperaciones y silencios.
- Medir la señal de escritura desde el último mensaje, objetivo de cinco segundos mientras siga procesando. Distinguir solicitud de señal y visualización en el dispositivo. Cancelar antes de enviar, al perder propiedad, ante un mensaje posterior o un error. Conservar separación de 1,5 segundos. Revisar tiempos máximos del trabajador, espera del modelo y límite real de Sigma antes de ajustar la agrupación.
- Ensayar ráfagas concurrentes en dos chats y varios estados por salida. Comprobar que uno lento no monopolice a los demás, que el barrido recupere trabajos abandonados y que las esperas válidas no agoten intentos. Comprobar límites, tiempos de espera, caída del proveedor y reinicio del proceso sin duplicar.
- Verificar validación de firma y challenge, aislamiento por negocio, revisión de ruta, teléfono autorizado, permisos revocados y opt-out durante un reintento. Proteger credenciales, URLs temporales y datos personales. Auditar los permisos mínimos de cualquier función SQL nueva. No tocar el 7602, Botpress o la suscripción compartida.

## Casos mínimos de aceptación

Usar los archivos existentes whatsapp-direct-drain-e2e, whatsapp-direct-turn, whatsapp-direct-delivery, whatsapp-direct-followups, whatsapp-inbox-recovery, whatsapp-pilot-isolation, whatsapp-route-roundtrip y los de promociones, pagos, postventa y llamadas. Ampliarlos por el camino real y evitar pruebas duplicadas. El ejemplo sintético de un modelo sólo valida la mecánica. Para evaluar naturalidad utilizar una conversación autorizada aparte y marcarla pendiente hasta observarla.

| Caso | Resultado exigido |
|---|---|
| Entrada duplicada o tres fragmentos | Un turno, una respuesta lógica. Una baja se respeta aun con un adjunto fallido |
| Estado temprano, tardío, duplicado o sólo leído | Misma decisión y un solo efecto. Ningún segundo envío |
| Caída tras la aceptación del proveedor | Se recupera evidencia o queda revisión explícita. No se repite a ciegas |
| Llamada con «así es» y luego «oki» | Un despacho autorizado. Cambio a chat, aplazamiento o destino distinto detienen la orden anterior |
| Audio inválido y texto siguiente | Audio aislado, texto atendido. Formato mixto correcto aceptado |
| Lead antiguo y número de otro negocio | Continuidad sólo con vínculo probado. Ninguna mezcla de memoria |
| Rechazo de una acción y recuperación | Se conserva el motivo válido, sin repetir indefinidamente la misma propuesta |
| Anuncio con UTM y retorno del lead | Campaña y anuncio correctos en primera y última atribución, y fila de CRM |
| Material parcial y cambio de curso | Orden correcto y ningún archivo obsoleto |
| Bono aceptado antes del recibo y cambio de plan | Una oferta vigente, mismo total y paquete correcto |
| Voz, cita y seguimiento | Resumen sólo si se prometió, un recordatorio, sin llamada automática por silencio |
| Pago duplicado y alta parcial | Un pago, una matrícula por curso, acceso sólo a los efectivamente activados |
| Canal pausado o regreso al código anterior | No hay dos emisores ni se reactivan reservas históricas |
| Falta de configuración y cola envejecida | Diagnóstico identifica la función afectada antes de una prueba real |

## Entregables que debemos dejar nosotros

1. Rama integrable, SHA por bloque, lista de archivos, cambios de configuración y migraciones justificadas. Si no se necesitan, declararlo. Construcción limpia equivalente a Sigma incluyendo las fuentes compartidas que todavía se importan de botpress-agent. No borrar esa carpeta.
2. Matriz de paridad, reproducción anterior y evidencia posterior. Para cada riesgo informar reproducido, corregido, cubierto sin cambio, pendiente externo o fuera del contrato. Guardar resultados de pruebas enfocadas, tipos, lint del cambio y build. Separar fallos previos. No declarar pruebas con modelo real si no se hicieron.
3. Herramienta de diagnóstico de sólo lectura, inventario histórico, simulación de recuperación y procedimientos de reparación por identificadores, con conteo esperado, precondiciones y salida segura. No ejecutar reparaciones históricas en esta etapa.
4. Guía de Sigma actualizada, ejemplo de variables sin valores secretos, comprobación de configuración efectiva, calendario de trabajos, alarmas, plan de prueba y reversión. Revisar que la guía no mande repetir la migración inicial.
5. Revisión de architect con hallazgos resueltos o expresamente pendientes. Resumen para Lucas con lo que cambió, lo que debe ejecutar y cómo verificarlo. Objetivo de una sola entrega integrable con cambios separables. ZIP sólo si el acceso a la rama no resulta suficiente.

## Apertura en Sigma y tareas externas

- Lucas verifica la rama, integra en main y despliega en su Vercel. Confirma SHA y configuración privada, migraciones si las hubiera y programación efectiva. No hacen falta cambios de webhook, Xendra ni credenciales por defecto.
- Preparar un mecanismo de apertura por participante y por bloque. Usar el 4497 para las continuaciones nuevas manteniendo la ruta pública vigente de los demás. No sustituir el alcance global del 4375 por un piloto exclusivo. Si no se puede aislar en producción, hacer primero una réplica aislada.
- Primera prueba autorizada con conversación nueva, texto, audio, material, oferta y llamada. Segunda con un acuerdo nuevo, promoción, Stripe de prueba aislado, Central de prueba y bienvenida. No mezclar cobros, registros ni altas reales. Una cita se confirma en un recorrido separado y el silencio se prueba sin marcar.
- Ante doble envío, llamada sin autorización, cruce de contactos o cobro incorrecto, detener el bloque afectado y preservar captura e identificadores. Volver al código compatible sin revertir a ciegas datos ni efectos externos. El anuncio a clientes se decide tras revisar los resultados. No procesar el historial al encender.
