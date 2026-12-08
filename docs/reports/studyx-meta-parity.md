# StudyX Meta 4375 — paridad y evidencia de estabilización

Actualizado el 8 de diciembre de 2026. Base: `7e8ae7d9e5370d6da5478a62379ef5255b2ce35d` (`origin/main` observado al iniciar). Rama de integración: `codex/meta-integracion-4375`. Candidato verificado: `82dd583`. **Brain 219 y prompt canónico 130 se conservan**; no se modifican sus contratos, instrucciones ni estrategia comercial. El modelo interpreta y redacta; el backend valida hechos, permisos, identidad y efectos.

Estado de entrega: correcciones integradas y verificaciones enfocadas locales. **Verificación local concluida**: tipos, lint, pruebas relevantes y build de producción; [evidencia y límites](meta-stabilization-20261208/verification.md). No acredita despliegue, apertura productiva ni aceptación de naturalidad. Las pruebas usan PostgreSQL descartable y proveedores interceptados, sin IA real, cobros, altas ni llamadas externas.

Plan, auditoría y límites originales: [registro de ejecución](meta-stabilization-20261208/execution.md) e [inputs completos](meta-stabilization-20261208/inputs/StudyX-plan-integral-Meta-4375-Codex.md). Procedimiento y mensaje para Lucas: [handoff](meta-stabilization-20261208/handoff.md). Operación: [runbook Sigma](../runbooks/studyx-meta-sigma.md).

## Funcionalidades A–I

“Corregido” describe el código integrado; “verificado local” identifica evidencia enfocada y no equivale a una prueba productiva. Los conteos se solapan y no se suman como una corrida general.

| Bloque / funcionalidad | Corrección o conservación | Verificado local | Externo / pendiente |
|---|---|---|---|
| A — llamada inmediata | Consentimiento actual, disponibilidad, destino y propietario/revisión; vigencia de solicitud; nueva entrada invalida el despacho anterior. Recibo tardío continúa por consumidor compartido | `whatsapp-direct-call-continuation`, `whatsapp-direct-turn`, barreras y caída de proceso antes/después de aceptación | Llamada real consentida; recepción/voz de Xendra o Retell y tiempos de Sigma |
| A — agenda y posllamada | Cita no autoriza marcar; confirmación ligada al recordatorio; resumen sólo con permiso registrado de B | Handler/cron de cita y continuidad, contratos de llamada y posllamada | Plantilla aprobada si corresponde, scheduler y prueba separada con silencio sin marcar |
| B — audio, imagen, video/documento | SHA256 hex/base64 estrictos de 32 bytes contra archivo real; origen, firma, tipo/tamaño y continuidad factual; caption conservado. Reacciones no conceden permiso | Reproducciones rojo/verde de hash, normalizador/ingreso reales, fallback sin proveedores reales; bloque inicial 59 unitarias/36 integraciones | Tokens, modelos y orden de fallback efectivos; archivos reales de prueba |
| B — baja y recuperación de medios | Caption STOP revoca antes de descargar/interpretar. Sucesor válido permite diferir medio transitorio nuevo por prueba durable exacta; agotados aislados | Caption STOP: 12 unitarias y 1 ingreso con revocación. `whatsapp-transient-media-recovery` y migración 06 | Abrir `media_recovery` sólo para participante y operaciones nuevas; observar cola y continuidad real |
| C — recibos y recuperación | Early receipt, resultado async persistido, recuperación acotada sin enviar. Read/delivered prevalece frente a failed viejo; rechazo llega al origen exacto | `whatsapp-direct-delivery`: 31 casos; cron HTTP de recuperación conectado | Entrega/lectura física en teléfono; Meta accepted/HTTP 200 jamás acreditan delivered |
| C — efectos diferidos | Misma conciliación inmediata/demorada; checkpoint sólo tras ledger, reporte y orígenes; cerca física conservada | Crash entre escrituras, replay, rechazo tardío y failed→read en origen | Monitorear pendientes y evidencia exacta; accepted/uncertain sin reenvío ciego |
| D — identidad y continuidad | Workspace+WABA+línea+sender verificados; legacy sólo con evidencia completa; sin fusión por teléfono. Reinicio conserva trazabilidad financiera | `whatsapp-thread-continuity`: 11; guards y pruebas de reparación acotada | Identificador sin teléfono sigue retenido; no inventar teléfono ni migrar identidad global en este corte |
| E — materiales | Par PDF+imagen se completa con ambas piezas; recuperación sólo de faltantes y curso/versión correctos; reenvío explícito conserva identidad | `course-program-delivery`: 10 casos, incluido parcial PDF entregado/imagen fallida | Staging de archivos y comprobación HTTP de las 114 rutas del despliegue |
| E — promoción y checkout | Intención adelantada ligada a ciclo/versión/curso se conserva; receipt revalida ruta/frescura/permiso en transacción. Compra adelantada no pierde aceptación ni crea otro checkout automático | `whatsapp-deferred-promotion-acceptance`: 8 casos vía `processStatus`, incluido rol runtime; plan/link posterior reutiliza pago exacto | Recorrido comercial con proveedor real y conversación nueva; no se prueba naturalidad con modelo sintético |
| E — cambio de curso/plan y reapertura | Se mantienen comprobaciones financieras, linaje, snapshots y aceptación; pago incierto/confirmado bloquea mutaciones inseguras | Subset existente de checkout y pruebas de intención/plan/link/reenvío | Prueba aislada de cambio/reapertura; no retirar ni recrear pagos reales como ensayo |
| F — Stripe, Central y postventa | Webhooks firmados, duplicados/orden, paquete exacto; alta parcial y aviso independientes; recuperación no repite pago/alta | Bloque F: 371 unitarias y 107 integraciones; HTTP Stripe y cron Meta reales con transporte interceptado | Stripe y Central de prueba aislados, permisos reales y bienvenida verificada sin credenciales en evidencia |
| G — CRM, UTM y memoria | Post-turn por captura/lote/decisión; first/last touch UTM, Sheets, candidatos, memorias seleccionadas y vectores; workers independientes de salida física | 31 unitarias y 4 PostgreSQL; scopes exactos, fallos de proveedores independientes; overloads de claims 4 args | Sheets/embeddings reales, latencia y permisos. No barrer jobs históricos al abrir |
| G — seguimiento | Cron dedicado Meta con participante/fecha/gate; agenda acordada y opt-out; conserva ramas antiguas apagado DIRECT | Seguimientos nuevos acotados y scheduler declarado en `vercel.json` | Lucas confirma ejecución efectiva; no basta declarar cron en repositorio |
| H — tiempos, typing y disponibilidad | Métricas por etapa con IDs técnicos; typing desde captura con revalidación; readiness canal/configuración/esquema/permisos | Tests enfocados de operaciones, configuración, readiness, typing y harness; diagnóstico sin secretos | Captura→typing visible→respuesta→entrega y percentiles en Sigma; Docker real si no se dispone de daemon |
| I — medios y reparación controlada | Diagnóstico sólo lectura por ámbito/ventana/revisión; CLI de reparación con fingerprint y una identidad; registra evidencia sin nuevos envíos | Tests de diagnóstico/operación/reparación; revisión de límites y fuentes | Operador revisa dry-run antes de una reparación expresamente autorizada; no se ejecutaron reparaciones históricas |

## Ensayo de migraciones y reversión compatible

El ensayo preparatorio de las seis migraciones `20261208010001`–`20261208010006` pasó sobre una copia de la base anterior `7e8`. En un clúster **nuevo PostgreSQL 17**, `roles.sql` + **140 migraciones ordenadas** + `seed.sql` pasaron literalmente (142 archivos). No se alteraron migraciones para salvar el ensayo. Un intento inicial en el clúster compartido se abandonó porque los roles PostgreSQL son globales y ya existían; no se cambiaron sus credenciales.

Fresh y upgrade coinciden en 13 columnas inspeccionadas y 18 funciones, incluyendo fuente, ACL y permisos comprobados. Continúan `whatsapp_inbox_settle` de cinco argumentos y claims de tres; los guards normales de aceptación tardía y append/snapshot conservan sus fuentes previas. Funciones nuevas sin EXECUTE de anon/authenticated. Código anterior **7e8** contra base actualizada: **21/21**, sólo `whatsapp-inbox-recovery` y `whatsapp-direct-turn`, con preload que bloquea tráfico externo. Esto acredita compatibilidad de esos recorridos, no una reversión completa de todos los servicios.

Evidencia privada local: `/private/tmp/studyx-migration-rehearsal.json`, SHA256 `ba47d92ed5ffd98afb74532297b49a3489e04b766e7dd1650061d53a2fa3e614`; contiene comandos, manifiesto de fuentes/logs y sus hashes. Los archivos URL y credenciales sintéticas no forman parte de la entrega. Puertos del laboratorio 55433/55434, sin acceso productivo.

La revisión final agregó `20261208010007_whatsapp_continuation_scan_progress.sql`. Se aplicó sobre fresh y upgrade; sus fuentes/ACL coinciden y el rol runtime no puede escribir directamente el checkpoint. El inventario final es de **141 migraciones / 143 archivos fresh**. Las cinco RPC examinadas de 05–07 permiten ejecución de orchestrator y la deniegan a anon/authenticated. El código anterior volvió a pasar **21/21** con el esquema final; [addendum](meta-stabilization-20261208/evidence/migration-rehearsal-07-rollback.json).

## Verificación final del candidato

Candidato `82dd583`, código `600240d`: 1.307 unitarias; 591 integraciones aprobadas tras revalidar los tres fallos, un smoke opcional omitido; 20 preview; TypeScript, lint y build aprobados. [Comandos, resultados, correcciones y límites](meta-stabilization-20261208/verification.md), [huellas protegidas](meta-stabilization-20261208/evidence/protected-sources.json). Architect aprobó el cierre técnico local sin hallazgos materiales abiertos. Los resultados históricos de la extracción Meta anterior pertenecen a otro candidato y no se usan como validación de esta estabilización.

| Aceptación externa | Estado |
|---|---|
| Integración en main y despliegue Sigma con SHA comprobado | PENDIENTE — Lucas |
| Variables privadas, migraciones faltantes y scheduler efectivos | PENDIENTE — Lucas |
| Recorrido autorizado 4497→4375 por participante y bloque | PENDIENTE — Lucas/participante autorizado |
| Stripe/Central aislados, voz y material servido reales | PENDIENTE — entornos de prueba autorizados |
| Naturalidad/venta del modelo real | NO EVALUADA en esta ejecución |
| Apertura general o anuncio a clientes | SIN ORDEN DE CORTE en esta ejecución |
