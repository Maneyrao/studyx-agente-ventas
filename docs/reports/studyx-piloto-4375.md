# StudyX · preparación del piloto 4375

Fecha: 2026-12-07. Etapas 0–5 ejecutadas en su alcance local; bloqueos externos documentados. La etapa 6 no se ejecutó.

Base de Lucas: `4e5a92fbebbbf130b1877741af0c755ff8daf3c8`. Código de aplicación: `2aa7699d13c6627f342ff17d84b15cb2eb6271c1`. El SHA de entrega final se informa fuera del propio commit, en el recibo del paquete. Rama local: `codex/studyx-piloto-4375`. No hubo push, merge a main, deploy, publicación ADK, cambio de Meta/Botpress ni escritura a bases compartidas.

Brain **v218**, prompt **v126**, modelo **deepseek-v4-flash**, planificación comercial **false**. Archivos de autoridad, brain, generados y código compartido permanecen idénticos a la base; hashes en [protected-hashes.json](evidence/studyx-piloto-4375/protected-hashes.json). La procedencia de release sólo se reancló al código local verificado; no se generó ni publicó un bot nuevo.

## Resultado técnico local

| Verificación | Aprobadas | Fallidas | Omitidas / pendientes |
|---|---:|---:|---|
| Integración completa, base nueva | 1288 | 0 | 21 omitidas |
| Unitarios completos | 5877 | 0 | 17 requieren DB; 7 TODO existentes |
| Proyección con DB, ejecutada aparte | 17 | 0 | 0 |
| Next real y replay | 1 respuesta lógica | 0 duplicados | Meta/DeepSeek simulados |
| Material público HTTP | 114 rutas | 0 | Archivo de 142 ficheros oficiales incluido |
| Build predeterminado Turbopack | Aprobado | 0 | No fue necesario fallback Webpack |
| Typecheck / ESLint completo / diff-check | Aprobados | 0 | 0 |

Primer hito registrado: captura **15 ms**, respuesta simulada **6383 ms**, 1 test ejecutado y 6 omitidos en esa primera selección. Después se ejecutaron los siete casos HTTP completos. El servidor `next start` final usa `after` real: captura **40 ms**, respuesta **5495 ms**, un modelo interceptado y una respuesta; el replay no vuelve a enviar. El chequeo HTTP verificó las 114 rutas del catálogo. No es aceptación del comportamiento de DeepSeek real.

Las 21 omisiones de integración corresponden a 20 pruebas del laboratorio anterior `studyx_whatsapp_preview` (fuera de este piloto) y un probe de readiness de despliegue sin destino remoto. Los 17 unitarios que requieren PostgreSQL se ejecutaron aparte con 17/17. Los 7 TODO de agent-a-multi-message-contract eran preexistentes. Nada omitido se cuenta como aprobado.

## Cambios y evidencia

- Se conservaron los tres commits de Lucas sobre espera, recuperación y build; no se reimplementaron. Los ocho fallos históricos se reprodujeron y corrigieron mediante fixtures que conservan los contratos. La suite final no presenta fallos; los ocho casos adicionales informados por Lucas sin nombres no se atribuyen a una corrección inventada.
- HTTP firmado desde GET/POST reales: 404, 503, challenge exacto, 403, firma inválida sin persistencia, bytes HMAC originales, cuenta/número ajenos, captura sin consumo, replay y recibos monótonos. Se comprobó también el callback en Next compilado.
- Identidad completa por workspace, WABA, emisor, participante y destino efectivo. Ausencia o ambigüedad deniega Meta. Capturas retenidas no se liberan al activar o ampliar el piloto. Recibos sin remitente se correlacionan sin generar nuevas acciones.
- Guardas independientes para materiales, voz, reservas de pago incluido USD 0,50, Central, postventa, proyecciones y seguimientos. Marcas durables sobreviven claims, retries, resultados tardíos y upserts; no se usan leases infinitos.
- Obligaciones financieras/CRM independientes conservan sus autorizaciones originales, con registro canónico y procedencia comprobada. Bindings, sales context o llamadas de otro workspace deniegan; la excepción nunca evita la política de un origen Meta.
- El cron de bonificación restringe candidatos y agotamientos al Meta autorizado cuando existe configuración de piloto; prueba del handler con GET/replay conserva íntegra una oferta Botpress debida. No se activó ni agregó un cron global. Recovery por minuto se conserva.
- Se ensayó Botpress → paused → Meta → paused → Botpress con dos consumidores, revisiones crecientes, trabajo en vuelo, captura retenida e incertidumbre. El ingreso legado con dueño equivocado responde 409 sin persistir venta.
- La revisión arquitectónica cerró los hallazgos materiales. Los fallos intermedios de serialización, alcance excesivo de la guarda y compatibilidad financiera se corrigieron en runtime; no se relajaron masivamente las pruebas ni se cambió la redacción comercial.

La matriz distingue recorrido conjunto y piezas separadas en [coverage.md](evidence/studyx-piloto-4375/coverage.md). Conteos, versiones y hashes de logs sin cuerpos están en [verification.json](evidence/studyx-piloto-4375/verification.json). Los informes de los frentes son fotografías de sus revisiones; prevalece esta verificación final. Logs de diagnóstico conservados localmente en `/private/tmp/studyx-piloto-4375-20261207/`, excluidos del ZIP.

## Estado remoto comprobado y credenciales

Sólo lectura: Sigma health devolvió `4e5a92fbebbbf130b1877741af0c755ff8daf3c8`; webhook GET 404 acredita captura apagada en ese momento, no ambos flags. Admisiones mantiene WhatsApp activo y apunta a Sigma. Meta confirmó pertenencia del identificador al 4375, WABA y app suscrita, `messages`, token válido con permisos y Graph v26.0. El callback efectivo tiene configuración de aplicación; instantáneas de retorno y verificador original están guardados en privado. No se infirió permiso de escritura.

Hay seis variables Meta disponibles, incluido un verificador dedicado generado una sola vez y sin activar. Directorio privado 0700, archivos 0600, fuera del repo y del paquete. No hay asignaciones vacías ni regeneración al reanudar. DeepSeek y cron existen como nombres de secretos de Admisiones; sus valores no se exportaron. Inventario público y requisitos en el [runbook](../runbooks/studyx-piloto-4375.md).

El conector Vercel accesible sólo ve el equipo personal: no permitió inspeccionar variables del Sigma de Lucas. Lucas debe confirmar DB/workspace, flags, claves vigentes, permisos de despliegue, proveedores e infraestructura. No se concluye que una clave falte en Sigma por no estar disponible aquí. El teléfono completo del 4497 se verifica por canal seguro antes de configurar la identidad; no se inventa desde el sufijo.

## Entrega y pasos pendientes

El paquete incluye bundle incremental desde la base verificada, recibo externo con SHA final, hashes SHA256, instrucciones, este informe, runbook, consulta agregada y materiales públicos oficiales. Se prueba la importación en un repositorio que sólo contiene la base; el candidato no estaba presente antes de importar. El ZIP excluye entornos, claves, bases, datos operativos de clientes y logs crudos. Credenciales y snapshots de retorno se entregan por canal seguro separado.

1. Lucas importa y revisa la rama local, confirma el entorno protegido y aplica sólo `20261207010002`; las anteriores fueron informadas como aplicadas, no se reaplican en Sigma. Compila con el material incluido.
2. Confirma variables, identidad completa, permisos, aislamiento real de Stripe/Central/voz/Sheets/audio y observabilidad. Si Sigma no permite ese aislamiento, usa un entorno separado de Lucas.
3. Despliega primero con captura encendida, respuesta apagada y Botpress como dueño; prueba challenge y POST firmado sin habilitar pendientes antiguos.
4. En ventana coordinada, verifica el retorno restaurable, concilia reservas/inciertos, pausa el 4375 en Botpress, pasa por paused con nueva revisión, aplica sólo el cambio Meta autorizado y habilita Meta con selector exacto.
5. Recién entonces Thiago envía «Hola» desde el 4497 verificado: una salida Meta, delivered/read y ninguna salida Botpress. Ante silencio, duplicado o fuga, pausar y conciliar según runbook.

Aceptación comercial con DeepSeek real, conectividad WhatsApp de extremo a extremo, operación general y apertura a terceros: **PENDIENTES**, fuera de esta ejecución local. No se consumió IA paga, no hubo llamadas, cobros, altas ni mensajes reales.
