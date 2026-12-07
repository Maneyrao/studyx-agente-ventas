# StudyX Meta — evidencia local de paridad

Ejecución del plan 2026-12-06, etapas 0–7. Sin push, despliegue, mensajes, llamadas, cobros, altas o escrituras compartidas.

## Referencia

- Base piloto: `24181349be505f9b99c8e8251879623cb437f2ca` (incluye `4df52b0`). Main verificado por fetch: `550d92d524794879da69ddcabb7b330e8142c70e`. Remoto piloto: `ce5fe5a`.
- Rama local: `codex/meta-direct-studyx`.
- Brain v218, canónico v126. Generados ambos SHA256 `063271820eaeec36a49d0ede11de8a8ec6ef152bfe4bd8b145ec6d6b3c6801c4`; canónico Markdown `a3364bc688dc1cfbe02a490e282662c0192cb53b275f7bbb796a2fba87a88911`; brain `2f38612dbe46d567c5c50722900785ee57e9730f482146824ac8f432e4cfd074`.
- Baseline: `npm run test:unit -- tests/unit/messaging/whatsapp-webhook.test.ts tests/unit/messaging/whatsapp-cloud-channel.test.ts`: 20/20, 408 ms.
- Revisión inicial architect: 8/10. Se exigen propiedad/revisión atómicas, idempotencia de efecto independiente del proveedor, ventana por chat empresarial, motor real sin stub, recuperación después de commit y propiedad de avisos.
- Alojamiento propuesto: consumidor acotado, despertar con Next after y recuperación autenticada independiente. Presupuesto, frecuencia y alojamiento efectivos de Sigma PENDIENTES; no se agrega horario por suposición.

## Etapas

Implementación local de etapas0–5 y revisión integrada realizadas; ver tabla final para verificación y entrega0–7. Golden DeepSeek real PENDIENTE: el plan excluye créditos y rondas masivas en esta ejecución.

## Verificaciones por paquete

| Etapa | Estado local | Evidencia | Limitación |
|---|---|---|---|
| 0 | APROBADO | Fetch y referencia; baseline unit 20/20, ingreso Postgres 5/5, typecheck | No verifica artefacto remoto |
| 1 datos | APROBADO | Commit `14372dc`; rutas/continuidad 14/14; revisión architect corregida | BSUID nuevo retenido; permisos de transporte se completan en consumidores |
| 2 | APROBADO en su alcance | Recuperación 7/7; wakeup/webhook/drain 15/15; persistencia webhook 5/5; ESLint | Composición del motor etapa 4; alojamiento aún pendiente |
| Cercos de efectos | APROBADO local | `whatsapp-turn-ownership` + `commit-before-outbound`: 6/6 | Revisión de integración final pendiente |
| Importación real | APROBADO local | Node + loader TS sin alias; hook prohíbe runtime: RED `BOTPRESS_RUNTIME_FORBIDDEN` → GREEN | Build completo pendiente |

La revisión de etapa 2 encontró y corrigió dos P1 con RED→GREEN: la cola de estados comparte ahora orden y lease sólo con estados; una entrada de Botpress sin número resuelve vinculaciones verificadas de la integración y retiene ambigüedad. Revisión acotada posterior: ambos resueltos, sin hallazgos nuevos.

La dependencia de esquema declarada es la misma Zui 2.4.1 que resuelve el SDK real de Botpress; no se cambian esquemas, brain ni prompt. El stub exclusivo de tests utiliza esa biblioteca real para representar los tipos del runtime. Los handlers nuevos usan `@vercel/functions` 3.12.1 para contadores y duración sin datos personales; no se consultó ni activó Observability remoto. Zod del backend conserva 4.4.3.

La prueba de procedencia H2 detectó el cambio de workflow durante la extracción (16/17 en la selección con importación portable). Es un bloqueo esperado del pin anterior: se re-fijará al candidato de código congelado antes de la verificación final, conservando brain v218/canónico v126. No se debilita el guard ni se publica el artefacto.

### Entrega y recuperación (etapa3)

Revisión architect completada tras dos rondas de correcciones: proveedor Botpress explícito aunque sólo haya credenciales Meta; rechazo429 confirmado con evidencia y reintento acotado; intención lógica y reserva atómicas; ventana de retorno derivada de ingresos Botpress verificados; excepción de plantilla previamente aprobada; liberación ante denegación concluyente antes de enviar; recuperación tras caída antes de iniciar un reintento confirmado. Los resultados inciertos siguen sin reenvío automático.

Pruebas finales de paquete: 24/24 integración (21 entrega,3 rutas),25/25 unitarias de canal/medios/typing/normalización, ESLint aprobado. Incluyen caídas reales de procesos hijo antes y después de un posible envío. No se llamó a Meta ni a modelos reales. Las migraciones03 y04 se aplicaron sólo en PostgreSQL descartable local.

El modo directo reutiliza transcripción Groq/Gemini y descripción de imágenes Gemini existentes. Los formatos no interpretables conservan el camino del modelo para pedir texto; no se agregaron intérpretes ni ofertas. Descarga y modelo suceden fuera de transacciones, con límites de tiempo/tamaño/tipo/hash y sin registrar contenido o URLs privadas.

### Motor único (etapa4)

Botpress y Meta invocan el mismo `runAgentATurn`, extraído del workflow activo. Se conservan contexto completo, herramientas, reparación, candidatos cercados, recuperación D2 del enlace, observación y commit. La adaptación directa usa servicios internos, sin HTTP contra sí misma ni límites del piloto.

Replay de los ocho recorridos del plan: datos faltantes, correo corregido, cambio de curso, promoción vigente, material solicitado, plan elegido, destino alternativo de llamada y entrada que invalida un borrador. Los doce casos del motor incluyen además paridad del contexto, reparación de verdad, rechazo seguro del enlace y presupuesto/reintento. Grupo enfocado inicial203/203; tras correcciones22/22 de control de frescura, ciclo del trabajo y proyección estricta.

La revisión cerró tres P1: captura firmada aún no ingerida invalida perfil/efecto obsoleto; llamada tardía reserva consentimiento, entrega y dueño dentro de la misma transacción antes del HTTP de voz; lead pendiente se recupera idempotentemente tras confirmar el lote. Un segundo análisis detectó la carrera inversa del snapshot SERIALIZABLE: migración05 agrega `ingress_revision`, separado de la revisión de propiedad. Una captura modifica esa fila y fuerza40001 en un snapshot anterior. RED reproducido y luego18/18 de ownership/webhook/directo aprobados, incluidos ambos órdenes de concurrencia.

La misma revisión consideró los tres P1 resueltos. El despacho de cita y recuperación de llamada fallida se completa en5B. El build de producción usa un tsconfig sin alias al stub; Botpress conserva su adaptador de runtime y comparte las mismas funciones puras.

### Compatibilidad del piloto

El piloto conserva conversación de texto y sus prohibiciones. Una comprobación interna única exige URL loopback, nombre real de base preview, workspace sandbox/staging activo, destinatario habilitado, lote completo firmado y coherente, sin vínculo directo ni rutas/historia registradas. Commit sólo conversation_only sin efectos, o el acuse de opt-out operativo preexistente; continuidad sólo partes persistidas de texto, autorizadas y sin links/adjuntos/acciones. Nunca se concede permiso por falta de token/ruta.

Pruebas en un cluster descartable separado55433: regresión del piloto RED9 fallidos/1aprobado antes del guard acotado; después10/10 aprobados (conversación HTTP, duplicados, entrega, lectura). Helper de procedencia: unitarias3/3 e integración2/2 con casos negativos de origen/lote mixto/canal directo/rutas. No se tocó el proceso, número ni configuración del piloto en uso.

### Postventa y compromisos (etapa5)

Postventa consume la misma notificación persistida por el pago verificado, separada de la matrícula en Central. El dueño Meta no requiere ID/configuración Botpress. Claim/delivery conservan propietario y revisión; Botpress registrado requiere nonce vigente incluso después de un viaje de ida y vuelta de propiedad. Narrativa y generación existentes se comparten; la plantilla de acceso sigue determinista y conserva cuenta nueva/existente, activación parcial e identidad exacta del paquete. Historia de acceso excluida del modelo y credencial configurada redactada del resto del historial de ese generador.

Revisión5A: un429 confirmado había quedado ambiguo sin recuperación. Se corrigió con evidencia durable del efecto exacto, plazo exacto de la base e intentos1–2; timeout sigue incierto. Integración16/16 y unitarios47/47. No se repite alta, pago ni bono al reintentar el aviso.

Citas, posllamada, chat y seguimiento comercial guardan snapshot de propietario/revisión. Material/link de B siguen sus nueve herramientas y permisos; resumen exige consentimiento de esa llamada. Destino alternativo sólo para voz. El template Meta implementa únicamente la cita ya aprobada/configurada, sin parámetros nuevos; el chat de Emma conserva su ventana entrante. Posllamada y cita tienen claves lógicas distintas. Pruebas nuevas5B:23/23; regresión95/95 antes del último caso adicional; unitarios238/238.

El consumidor comercial vencido es `/api/cron/course-bonus-followups` → `dispatchDueCommercialFollowupsV1` → Meta compartido; no necesita evento Botpress. Se probó esa invocación real con transporte interceptado. El horario aún no se provisionó: la ausencia del cron se registra como dependencia operativa y no como recuperación alojada aprobada.

### Revisión final y correcciones

El architect revisó el diff contra piloto/main, archivos nuevos, migraciones, propiedad y reversión. Encontró cuatroP1 y dosP2; se corrigieron antes del candidato congelado:

| Hallazgo | Corrección y evidencia pertinente |
|---|---|
| Modo directo apagado destruía avisos pendientes | Disponibilidad antes del claim/modelo; holds demostrablemente previos al envío conservan trabajo/narrativa. Tests false→true y cambio de dueño durante composición |
| Guardia de dueño impedía guardar resultado histórico de voz | Resultado y `no_contactar` se registran/revocan aunque cambie el dueño; selección y nuevos efectos se cercan por separado |
| Contención entre chats retenía respuesta para siempre | Espera recuperable con prueba del efecto propio no enviado y dueño vigente; incluye liberar la reserva entre rechazo y clasificación. Inciertos siguen retenidos |
| Recibo se consumía antes de recuperar llamada ocupada/interrumpida | Recibo y mensaje conservan espera; se consulta sólo el recibo/parte pertinente. Conciliación usa identidad interna sin remarcar; dos procesos hijo se interrumpen antes/después de aceptar |
| Seguimiento Meta omitía recuperación existente de Botpress | `executeCommercialFollowup` compartido conserva fallback de generación y contenido inválido; misma redacción/política |
| Cada envío recorría todo el historial de recibos | Envío acotado a outbound/intento; captura de estado específica; barrido histórico explícito limitado100 |

El control de configuración directa también conserva trabajo como `waiting` si el dueño/revisión siguen vigentes y faltan flags/clave del proveedor. La pérdida real de dueño mantiene el cerco. Unitarios de recibo/configuración11/11; integración de recuperación de llamada12/12, incluidos procesos hijo reales. Las pruebas demuestran transporte/efectos, no naturalidad comercial.

## Verificación final del candidato

Código de aplicación congelado: `63408bd5d1199713b045c3b0e364f1dccbb4213b`. Los resultados finales se completan después de los comandos completos. El pin de procedencia se actualiza en un commit de herramientas/documentación posterior; no modifica el código desplegable. Todos los comandos usan `env -i`, dependencias reales y configuración local sintética. Integración rechaza destinos remotos sin modificar el guard; preload `tests/helpers/local-only-network.cjs` bloquea sockets externos antes de DNS. PostgreSQL17+pgvector descartable:55434 para actualización desde la base previa;55432 para esquema completo limpio;55433 para regresión preview separada. El piloto en uso no se detuvo ni modificó.

Revisión final del architect cerrada sin hallazgos materiales pendientes después del ajuste de contención/TOCTOU. Paquete afectado final:38/38 PostgreSQL (26 entrega+12 motor/llamadas). El detalle exacto del candidato contra main está en [studyx-meta-main-diff.txt](studyx-meta-main-diff.txt); incluye las diferencias heredadas del piloto, no sólo los commits de esta sesión.
