# Mensaje preparado para Lucas — no enviado

Lucas, consolidé la entrega en el fork personal Maneyrao/studyx-agente-ventas, rama `claude/consolidacion-emma-auditoria`. Usá el HEAD final de esa rama y verificá su SHA contra la entrega; la base fijada de fuentes es `2d792ca40af6a7672e1731605ad7a5276e8ba4d9`, con brain v229/canónico v135. La base incluye también la protección del flusher ante claves antiguas inválidas, la preservación del harness y el bloqueo de autodeploy de esta rama. No mezcles prompts generados de otras ramas.

Están integrados datos de contacto, llamadas por nombre de pila, reconfirmación/correo escrito, soporte persistente sin venta mientras la incidencia siga abierta, correcciones de recuperación/índices/Sheets y Zelle completo bajo flag apagado. Bonificados y Stripe (USD 360, 6×60 y 12×30) se preservan. Un comprobante jamás habilita el alta; la confirmación bancaria manual encola fulfillment de forma transaccional.

StudyX sigue con la versión anterior en producción; no apliqué migraciones ni escribí datos en bases remotas, no cambié 4375/7602 ni hice llamadas, mensajes, correos, cobros o altas reales. El push de la rama queda bloqueado para autodeploy Vercel por configuración exclusiva de esa rama. Los worktrees anteriores y sus cambios se conservaron.

Antes de integrar/publicar, leé [resumen](README.md), [57 hallazgos](hallazgos-57.md), [pruebas](verificacion.md), [14 incidencias/persona](emma-14-y-personalidad.md) y [runbook de migración/despliegue/reversión](../../runbooks/consolidacion-emma-2026-12-15.md). El manifest enumera19migraciones con SHA256. Ejecutá primero la preparación concurrente en autocommit y luego sólo migraciones pendientes, en orden; no uses el push histórico de septiembre ni un runner transaccional para 80004.

Hay un requisito de rollout concreto: Botpress viejo y backend nuevo no son compatibles en forma mixta. Coordiná una pausa durable que conserve capturas, evite nuevos claims y deje terminar leases, sin apagar captura ni vaciar scope. Durante esa ventana: esquema→backend→Botpress229, verificar contratos/readiness y recién reanudar. Si esa pausa no está comprobada, no iniciar rollout. No liberar leases financieros o envíos inciertos para acelerar la ventana.

Revisá también el [preflight posterior](preflight-despliegue.md): ya hay bundle ADK construido y tooling de eventos corregido (`0a1de2b`, 86 pruebas), pero el preflight completo sigue fallido. El remoto conserva `whatsapp.disabledChannels=["channel"]` y la definición local omite el campo. Resolver esa diferencia preservando las conexiones, sin relajar la guarda. Confirmar el destino productivo efectivo y su base antes de decidir cuáles de las 19 migraciones faltan; la inspección de la conexión cacheada no acredita ese inventario. El mismo informe registra la publicación accidental de un archivo de diagnóstico en un proyecto separado, su retirada verificada y los límites de la auditoría; no actualizó StudyX. No repetir `vercel env run`.

Mantené Zelle, agenda automática y lanes apagados. Antes de dinero live, resolvé X-06/múltiples sesiones y C-23/refunds-disputas del paquete3 o definí su aceptación explícita; verificá Stripe (montos, entorno, referencias, webhook y término de 6/12ciclos), Central, canales oficiales, monitor/alertas y cron único. Zelle necesita además contrato remoto Central, correo idempotente y segundo factor administrativo; nunca habilitar por un screenshot.

La naturalidad conserva la referencia v123/brain v215 y decisiones autorizadas posteriores. Las32 charlas reales y aceptación del modelo no se ejecutaron por faltar conexión de lectura dedicada y presupuesto/fixtures aprobados. La comparación sintética mide guardas, no esa aceptación.

Validación local:6.581 unitarias y 1.836 integraciones aprobadas,20 preview Meta aparte; TypeScript de ambos proyectos y fuentes instrumentadas, lint y build Next predeterminado correctos. Las omisiones externas/TODO están documentadas. Consultar verificacion.md/resultados.json y revisión final del architect junto a esta entrega. Para revisar sin pisar tu árbol, obtené la rama del fork en un worktree nuevo. No es una instrucción de desplegar automáticamente.


El agente architect aprobó la entrega Git sin hallazgos materiales pendientes. Esa revisión conserva los bloqueos y condiciones de rollout descritos en el runbook; no autoriza activarlos.
