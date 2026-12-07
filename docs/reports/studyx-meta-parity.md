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

Código de aplicación congelado: `319414b8ba77cb629a5224615a25356bbff8feda`. Los resultados finales se completan después de los comandos completos. El pin de procedencia se actualiza en un commit de herramientas/documentación posterior; no modifica el código desplegable. Todos los comandos usan `env -i`, dependencias reales y configuración local sintética. Integración rechaza destinos remotos sin modificar el guard; preload `tests/helpers/local-only-network.cjs` bloquea sockets externos antes de DNS. PostgreSQL17+pgvector descartable:55434 para actualización desde la base previa;55432 para esquema completo limpio;55433 para regresión preview separada. El piloto en uso no se detuvo ni modificó.

Revisión final del architect cerrada sin hallazgos materiales pendientes después del ajuste de contención/TOCTOU. Paquete afectado final:38/38 PostgreSQL (26 entrega+12 motor/llamadas). El detalle exacto del candidato contra main está en [studyx-meta-main-diff.txt](studyx-meta-main-diff.txt); incluye las diferencias heredadas del piloto, no sólo los commits de esta sesión.

### Resultado final local

Aplicación: `319414b8ba77cb629a5224615a25356bbff8feda`. Procedencia/instrumentación y resultados completos: [studyx-meta-verification.json](studyx-meta-verification.json). Rama `codex/meta-direct-studyx`; los commits posteriores son herramientas, tests y documentación. No push ni despliegue.

| Recorrido | Estado | Evidencia | Riesgo o próximo paso |
|---|---|---|---|
| Unitarios completos | APROBADO |5865 aprobados,0 fallidos;18,70s;322 archivos aprobados |17 omitidos por requerir DB se corrieron aparte;7 TODO previos |
| Proyección/Sheets con DB local y proveedor simulado | APROBADO |17/17 aparte |No acredita escritura real en Sheets |
| Integración completa, resultado bruto | FALLIDO |1240 aprobados,8 fallidos,21 omitidos;96,32s |8 fallos idénticos al piloto original;extensiones locales completas antes de esta corrida |
| PostgreSQL/extensiones | APROBADO |Base limpia+upgrade;pgvector,pgcrypto;search_path public,extensions;5/5 referencia y1/1 Telegram candidato |Histórico de migraciones compartidas sin consultar |
| Preview omitido por nombre de DB | APROBADO |20/20 en cluster separado55433:seis archivos juntos sobre el SHA final |Fixture de recuperación declara ahora conversation_only igual que el piloto real; sin ampliar permisos |
| Texto/motor/material/entrega Meta | APROBADO local |26 entrega+12 turnos/llamadas; replay y cortes de proceso |Modelos/transportes interceptados; no prueba naturalidad |
| Pago repetido/alta/postventa | APROBADO local |Stripe18/18;worker Central45/45;postventa16/16 |Sin cobros, altas ni credenciales reales |
| Voz, citas y seguimiento | APROBADO local |Retell24/24;posllamada21/21;directos23/23;bonus followup27/27;call store4/4 |Proveedor de voz interceptado; confirmación y propiedad siguen obligatorias |
| Typecheck raíz+Botpress; ESLint | APROBADO |exit0 en ambos paquetes y lint completo |No sustituye pruebas comerciales |
| Next producción con Webpack | APROBADO |`npm run build -- --webpack`,exit0;33,47s;28 programas/114 rutas de material |Turbopack predeterminado FALLIDO por EPERM local en PostCSS; no se cambió bundler |
| Consumidor real Botpress | APROBADO |ADK build exit0;bundle instrumentado21.125.178bytes;finalize validó inventario completo |Sólo caché pública de tres interfaces versionadas;sin secretos/auth/publish |
| Ausencia de stub en artefactos | APROBADO |207 archivos Next+2 BP sin test-stub;importación física Node prohíbe runtime |Botpress nativo conserva su runtime real |
| Golden DeepSeek real / aceptación comercial | PENDIENTE |No ejecutada por exclusión de créditos del plan |Presupuesto y staging autorizados;No-romper general aún no certificado por los fallos previos |

Los21 omitidos de integración son20 dependientes del nombre preview (ejecutados aparte) y1 health Gemini real, pendiente sin clave/créditos. Los7 TODO unitarios no se eliminaron. La suite completa no se presenta como verde ni se suman corridas parciales para ocultar fallos.

### Fallos previos reproducidos

Comparación con la aplicación exacta archivada desde `24181349be505f9b99c8e8251879623cb437f2ca`, en `studyx_baseline` local aislada:126 aprobados,10 fallidos al seleccionar los ocho archivos inicialmente afectados. Se verificaron todos los archivos del archive: el único ajuste fue omitir creación repetida de dos roles globales locales, conservando todos los grants y el código. Dos fallos eran de infraestructura local (pgvector visible en search_path y pgcrypto faltante);tras completarla,5/5 de esos dos archivos aprobaron. Permanecen estos ocho, con los mismos nombres y resultados en base y candidato:

| Archivo de integración | Casos | Resultado observado en ambos |
|---|---:|---|
|`agent-a-logical-history.test.ts`|2|Historia esperada de cuatro entradas recibida con tres;proyección física esperada10 recibida9 |
|`channel-acceptance-receipt.test.ts`|3|Fixture de oferta no autorizada antes de las aserciones de acuse:lagging,timeless y never-submitted |
|`claim-context.test.ts`|1|La acción de llamada sigue habilitada en el caso de corrección de teléfono propuesto |
|`delivery-attempt-fencing.test.ts`|1|La respuesta conserva la frase previa al enlace y difiere del texto literal esperado |
|`direct-course-bonus-service.test.ts`|1|Se rechaza el caso de queja literal precedida por pregunta de descuento |

Los nombres exactos, hashes de logs y las dos referencias están en el JSON. No se alteraron lógica comercial ni estas aserciones para forzar una aprobación. El contrato de error de identidad que sí regresó con esta rama se corrigió:mantiene CHANNEL_IDENTITY_CONFLICT y conserva el nuevo rechazo de cuenta;continuidad11/11. Las aserciones unitarias de ubicación se actualizaron al motor compartido y se mantuvo la contención/final policy/rollback;el mirror no ejecutable del workflow se regeneró sin tocar prompts.

### Tiempos y operación pendiente

Duraciones medidas de suite:unitarios18,70s;integración96,32s;Next33,47s. En la corrida completa final, cada archivo conserva su duración en el log y en la evidencia; esos valores incluyen trabajo local y transportes interceptados. Son tiempos de fixtures locales con proveedores interceptados. Los timestamps `acceptedAt` de esos dobles no sirven para medir latencia real y no se usan como tal.

Captura→primer indicador→respuesta→entrega al teléfono y antigüedad de cola alojada:PENDIENTE. Se probó orden del typing antes de normalizar,refresh20s,pausa1,5s y vencimientos/reintentos;el límite del drain es45s con lease120s. El diagnóstico local final registró98 capturas/74 vinculadas directas y ninguna fila de trabajo restante;son datos descartables y no acreditan salud de una cola real. HTTP200 sigue significando aceptación, nunca entrega física.

### Procedencia y entrega a Lucas

- SHA de aplicación:`319414b8ba77cb629a5224615a25356bbff8feda`.
- Instrumentación:`studyx-release-provenance-v1`,SHA256 `a2f83060523b616c49edf096ac1d65227b02d2104e15500acf8b61438fe44da8`.
- Bundle BP instrumentado SHA256:`bc8b0972445e79af635fd921784474e6a4a76a8449bcc590db9ee0a565aff872`;no es la fuente sin modificar y no se publicó.
- Runbook:[studyx-meta-sigma.md](../runbooks/studyx-meta-sigma.md). Inventario exacto:[studyx-meta-main-diff.txt](studyx-meta-main-diff.txt).

| Recorrido | Estado | Evidencia | Riesgo o próximo paso |
|---|---|---|---|
|Código local/revisión del alcance|APROBADO|Motor compartido,rutas y seis hallazgos materiales cerrados;hashes comerciales intactos|Aceptación general PENDIENTE por ocho fallos previos y golden real |
|Publicación remota|NO APLICA|Sin push ni PR publicado|Thiago debe autorizar/publicar posteriormente |
|Sigma desplegado|PENDIENTE|Ningún deploy ejecutado|Lucas revisa,migra y despliega deshabilitado |
|Consumidor recuperable alojado|PENDIENTE|Código y recuperación local probados|Provisionar presupuesto/ejecutor y barridos inbox+commercial;sin horario nuevo |
|Prueba real del7602|PENDIENTE|Sin cambios al piloto en uso ni envío real|Aislamiento,participante y proveedor de prueba autorizados |
|Corte del4375|NO APLICA|Sin orden de corte ni cambios de producción|Aceptación y orden expresa posterior |

Texto para Lucas:“La rama local `codex/meta-direct-studyx` conserva brain v218/prompt v126 y habilita transporte Meta detrás de flags apagados y rutas explícitas. Aplicación319414b;ver runbook y evidencia. Unitarios/builds aprobados;integración conserva ocho fallos reproducidos del piloto original. No está publicada/desplegada ni aceptada comercialmente. Revisar esos fallos y presupuestar recuperación/golden antes de probar el número aislado;no cortar producción.”

El chequeo final contra main corrigió sólo dos líneas vacías al final de módulos portables;se volvió a fijar la procedencia y a ejecutar las suites/builds sobre319414b. Una ejecución unitaria sin permiso de IPC tuvo EPERM en tsx;la corrida completa final con ese permiso local pasó5865/5865 sin modificar tests ni abrir red externa. `git diff --check origin/main...HEAD` y el chequeo del árbol de trabajo pasaron. El JSON no oculta los fallos previos ni los diagnósticos de entorno.

Revisión de cierre del architect:sin hallazgos materiales pendientes en código/documentación revisados. Confirmó orden de migraciones,reversión con propiedad,prerequisitos de scheduler,estados de aceptación y coincidencia de los15 hashes de logs con el inventario exacto del candidato. La rama/worktree se conservan para Lucas;la fuente congelada y el artefacto se distinguen del HEAD posterior de documentación.
