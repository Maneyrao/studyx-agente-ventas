# Estabilización Meta 4375 — registro de ejecución

Base: `origin/main` y salud pública de Sigma `7e8ae7d9e5370d6da5478a62379ef5255b2ce35d`, consultadas el 8/12/2026. Árbol equivalente a `64e1645`. Rama de entrega: `codex/meta-integracion-4375`. El checkout de referencia y main no se modifican.

Especificación y evidencia originales completas en [inputs](inputs/StudyX-plan-integral-Meta-4375-Codex.md). Se ejecuta ese plan; este registro documenta resultados, no lo sustituye.

## Límites de la evidencia

Sólo PostgreSQL local descartable, handlers reales y transportes interceptados. Un preload rechaza sockets externos. No se usan credenciales de producción, modelos pagos, mensajes, llamadas, Stripe o Central reales. Las pruebas sintéticas acreditan mecánica, aislamiento y persistencia; no naturalidad ni funcionamiento productivo.

La prueba real desde 4497 al 4375 y la configuración privada/programación efectiva de Sigma corresponden a Lucas. El conector Vercel no permite leer el proyecto Sigma (404); la consulta pública de salud sí identifica la versión. La rama de entrega tiene `git.deploymentEnabled=false` para su nombre exacto, según la [documentación oficial](https://vercel.com/docs/project-configuration/git-configuration); no se cambia la política de main.

## Registro por responsabilidad

| Bloque | Resultado observado | Evidencia enfocada | Estado |
|---|---|---|---|
| A llamadas | Recibo tardío/lectura conectado; consentimiento natural, oki pendiente/clasificado, negativa, destino, revisión, vigencia y lease | `whatsapp-direct-call-continuation`, `whatsapp-direct-turn`, pruebas de consentimiento | Integrado; nueva continuación cerrada fuera del alcance configurado |
| B medios | Huellas hex/base64 equivalentes verificadas contra archivo, fallback factual, caption y texto posterior | 59 unitarias y 36 integraciones del bloque; reproducción rojo/verde de hash mixto | Integrado |
| Infraestructura | Decisión y causas persistidas; espera separada de error; agotados aislados; reapertura de lote recupera su job | `whatsapp-stabilization-recovery`, `whatsapp-inbox-recovery`: 9 casos | Integrado |
| C recibos | Early receipt, resultado diferido guardado, rechazo tardío y lectura posterior, reparación sin reenvío | `whatsapp-direct-delivery`: 31; recuperación invocada desde GET cron | Integrado |
| D identidad | Vínculo legacy exige evidencia completa, sin fusión telefónica; reinicio mantiene historial financiero | `whatsapp-thread-continuity`: 11; código del reset existente | Verificado; CLI controlado integrado |
| E materiales | PDF aislado no completa el par; confirma ambas piezas y recupera sólo faltantes | `course-program-delivery`: 10 | Integrado |
| E promoción/checkout | Aceptación adelantada conserva ciclo, versión, plan y linaje de pago; recibo revalida la prueba exacta | `whatsapp-deferred-promotion-acceptance`, checkout y promoción | Integrado |
| F pago/alta/postventa/voz | Contratos existentes cubren duplicados, orden, paquete, alta parcial y notificación independiente; HTTP Stripe/cron Meta añadidos | 371 unitarias y 107 integraciones del bloque | Cubierto sin cambios de contrato; wiring integrado |
| G CRM/memoria/atribución/agenda | UTM first/last touch; post-turn automático acotado y cron Meta; permisos revalidados al ejecutar | `whatsapp-direct-post-turn`, `whatsapp-direct-followups`, claims con rol runtime | Integrado |
| H tiempos/disponibilidad/operación | Tiempos por etapa, typing desde captura, readiness y diagnóstico por canal/ámbito | `whatsapp-operations`, readiness, configuración y typing | Integrado |

Los conteos por bloque se solapan: no se suman como si fueran una corrida única. Se añadirá una verificación integrada final del candidato congelado.

## Decisiones de seguridad e idempotencia

- La aceptación HTTP de Meta no equivale a entrega. Lectura confirma entrega; evidencia antigua no degrada una entrega confirmada.
- `physical_send_state=started` es una cerca histórica contra duplicados. Se conserva y se añade `physical_send_completed_at` para el resultado físico conocido.
- Un timeout o caída tras posible envío conserva incertidumbre. La recuperación consulta y aplica evidencia exacta; no vuelve a enviar a ciegas.
- Los recibos históricos pueden conservar evidencia. Las continuaciones nuevas exigen participante, cuenta, línea, revisión y operación posterior a `enabledAt` del alcance de estabilización. El selector público vigente no se sustituye por el selector de prueba.
- El commit de la última guarda de llamada es el punto local de autorización. No existe una transacción atómica con el proveedor telefónico; una entrada capturada antes de esa guarda impide marcar. El lease y los resultados ambiguos conservan la exclusión.
- El modelo conserva interpretación y redacción. No se agregan decisiones comerciales, plantillas de venta ni planner.

## Revisiones independientes

Architect inicial: continuar con consumidor único, continuidad durable, gate por operación nueva y revalidación bajo candado. Revisión puntual de la frontera telefónica: liberar sólo una solicitud probadamente no enviada mediante su lease; nunca tratar un timeout como no enviado ni sobrescribir un claim posterior. Esas condiciones se implementaron y se probaron con barreras y caída de proceso.

La revisión final detectó y corrigió tres defectos adicionales: barrera de llamada basada en recepción durable `(received_at,id)`; recuperación con filtros de bloque y checkpoint por candidato después de comprobar presupuesto; revalidación de ruta, apertura e interruptor global dentro del callback diferido. Los tres se reprodujeron antes de corregirlos. Architect confirmó que no quedan hallazgos materiales estáticos abiertos en el candidato final `82dd583`; la evidencia integrada se registra en [verification.md](verification.md).

El checkpoint de recuperación es metadata acotada por decisión, cuenta, línea y revisión. No tiene payload, horario, lease ni ejecutor. No crea otra cola ni marca candidatos omitidos por deadline como procesados. Las funciones nuevas conservan el aislamiento y los permisos runtime; anon/authenticated no pueden ejecutarlas.

Los ocho archivos protegidos de cerebro, prompt, autoridad y catálogo son idénticos a la base: [huellas](evidence/protected-sources.json). El re-pin conserva brain 219 / prompt 130. No se modificaron main, el checkout de referencia, contratos externos ni datos de producción.

Architect aprobó el cierre técnico local de `82dd583` (código `600240d`) tras revisar la evidencia integrada y las correcciones finales. No quedan hallazgos materiales abiertos de esa revisión. [Commits por responsabilidad](commits.md), [handoff y mensaje para Lucas](handoff.md).
