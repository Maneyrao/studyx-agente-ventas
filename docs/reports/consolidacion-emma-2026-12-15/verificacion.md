# Verificación de la consolidación

Fecha 15-dic-2026. Código final y base de preparación `2d792ca40af6a7672e1731605ad7a5276e8ba4d9`, brain v229/canónico v135. La última corrección añade únicamente dos CASE para proteger los casts de claves antiguas en Sheets. Después de esta base sólo cambian documentación y procedencia. Resultados compactos y hashes de logs: [resultados.json](resultados.json).

## Resultados finales

| Comprobación | Resultado |
|---|---|
| TypeScript raíz y Botpress |0 errores en ambos proyectos|
| TSC de fuentes Botpress instrumentadas |0 errores, sobre copia aislada del snapshot final|
| ESLint completo |0 errores/advertencias|
| Unitarias/contratos, todos los harness locales habilitados |6.581 aprobadas,0 fallos,11 evaluaciones reales omitidas,7 TODO;368 archivos/6.599 casos|
| Integración/replay regular con HTTP local |1.836 aprobadas,0 fallos,21 omitidas;176 archivos/1.857 casos|
| Preview Meta, harness dedicado |20/20,6 archivos, transportes/modelos simulados|
| Next production build predeterminado |Turbopack 16.3.0,exit0;114 materiales y42 páginas estáticas, copia aislada|
| N-1 sobre esquema final N |59/59: Stripe20, postventa y drainE2E;3 archivos|
| Procedencia después del pin final |23/23 aprobados, incluidos en la suite unitaria final|
| Preparación concurrente de índices |Dos ejecuciones; índice inválido simulado reconstruido, valid/ready true|
| Herramienta PG local |bash-n y guardas running/stopped/sentinel/symlink verificadas sin pérdida de datos|
| Comparación sintética de3 guardas |10 casos: candidata10/10, desplegada f9d6183 5/10; sin modelo ni runtime completo|

No sumar corridas focales con globales: muchas assertions se repiten. Los 20 casos preview se reportan aparte de los skips de la suite regular. Los 11 casos DeepSeek y 1 Gemini real permanecen deshabilitados. Los7 TODO históricos tienen [mapa de evidencia y límites](multipart-y-omisiones.md), no se declararon verdes.

## Entorno y reproducción

Node/Bun y dependencias ya instalados. El health público observado18:18:36UTC confirmó f9d6183 con statusok, sólo lectura sin datos de clientes. Todos los procesos usaron env-i, NODE_ENV=test, sin cargar.env ni claves reales. Sólo loopback PostgreSQL/HTTP y providers simulados; cero modelos, llamadas, correos, mensajes, cargos o altas reales. Se requirió permiso de sandbox sólo para sockets locales/IPC. No se aplicó SQL remoto.

- TypeScript: ./node_modules/.bin/tsc --noEmit -p .; mismo comando en botpress-agent con su tsconfig.
- Lint: ./node_modules/.bin/eslint . --max-warnings=0.
- Unitarias: vitest run --config vitest.config.mts --maxWorkers=2, TEST_DATABASE_URL y DATABASE_URL al PG local55432/studyx_test; PATH incluye Bun. El flag de evaluación real no se habilita.
- Integración: vitest run --config vitest.integration.config.mts --maxWorkers=1; TEST_DATABASE_URL a55434/studyx_test, POST_CALL_HTTP_DATABASE_URL misma base con startup option role=orchestrator_role. Ese rol permanece NOLOGIN, sin alterarlo.
- Preview: seis archivos meta-test-delivery/phone-loop/prepare-meta-test-turn-recovery/restricted-meta-test-turn/whatsapp-emma-preview/whatsapp-meta-test-identity sobre DB local studyx_whatsapp_preview; sólo allí scripts/sql/meta-test-queue.sql y meta-test-delivery.sql.
- Comparación offline reproducible: ./node_modules/.bin/tsx evals/consolidacion-15dic/compare-guards.mts /private/tmp/studyx-guard-comparison.json. Extrae tres módulos de f9d6183 con git show y evalúa diez frases sintéticas sin proveedores.

Se aplicaron desde cero las 19 migraciones delta y seed en PG17 UTF-8 (82 tablas públicas); también se verificó upgrade local sin descartar datos. La preparación concurrente se ejecutó en autocommit y se comprobó recuperación de índice inválido. El rendimiento/backfill con volumen real y el esquema remoto requieren Lucas; no se usa una medición local para certificar producción.

## Fallos investigados y conservados como evidencia

1. Global temprana: unit 6548pass/5fail/28skip/7todo; integración 1698pass/90fail/30skip. Es historia, no resultado final. Se preservaron logs y correcciones previas.
2. Fixture de reloj anterior: system-job-time-semantics fallaba igual en f9d6183/d3078f9; fc3bf22 fija Date.now sin bajar el umbral. Metadatos de brain/procedencia se alinearon con 229/135 y pin revisado. El error IPC de tsx y la falta de Bun en PATH limpio fueron de entorno; corregidos sin cambiar runtime.
3. Los requisitos de correo escrito invalidaron fixtures de pagos/voz anteriores. Se reemplazaron con ingesta, confirmación y solicitud posteriores reales del harness, conservando asserts operativos. También se encontraron y corrigieron defectos reales: fence de piloto, autoridad del snapshot, retorno temprano de voz, orden de locks y trigger de revisión por nombre.
4. La primera global consolidada regular quedó 1824pass/1fail/30skip. El único fallo era post-link-negotiation cambiando sólo contacts.email; c3e715b prueba corrección canónica reconfirmada con snapshot anterior inmutable. Archivo44/44 y revisión architect favorable.
5. Intento de reunir TODOS los harness en una DB preview:1851pass/3fail/1skip. Clonar objetos no copió el ALTER DATABASE search_path=public,extensions, afectando format_type/digest; las políticas especiales por nombre preview permiten leer mensajes y contradicen deliberadamente el test de RLS regular. No se cambiaron tests ni políticas para ocultarlo. Los3 archivos pasaron14/14 en studyx_test y architect aprobó separar ambos harness. Ambas DB y logs se preservaron.
6. Preview dedicado: primera11pass/9fail por tablas auxiliares ausentes; tras instalar exclusivamente su SQL protegido,20/20. No es una migración pendiente de producción.
7. El primer arranque N-1 carecía de node_modules; no cuenta como test funcional. Se reutilizaron dependencias existentes y la fuente f9d6183 permaneció intacta. La corrida59/59 se repitió contra esquema final N.

8. Otra corrida regular coincidió con suspensión del equipo:1829pass/5fail/21skip. pmset confirmó ciclos de Sleep de237/234/670/667 s y reactivación14:40:30ART, alineados con duraciones de237–641s en los cinco fallos. El test de deadline tiene finally, pero su limpieza no se completó tras la suspensión y dejó LOGIN temporal; se restauró sólo el rol local aNOLOGIN/passwordNULL. Los cinco archivos pasaron60/60 con caffeinate acotado al proceso, mismos límites/asserts y sin cambiar runtime. Se verificó rolNOLOGIN y0conexiones antes de repetir global. No se cambiaron ajustes permanentes de energía.

9. La primera global protegida sobre la DB reutilizada quedó1828 pass/6fail/21skip, sin los fallos temporales. Se localizaron filas de fixtures de corridas previas: un follow-up válido de Bonus invariants alteraba el contador de un dispatcher global;247 proyecciones elegibles desplazaban las filas esperadas fuera del LIMIT 100. Esos tests/dispatcher son anteriores y mantienen supuestos de base nueva; la suite no está certificada como reentrante sobre una DB reutilizada. El clúster completo quedó preservado. Además, la clave lead malformada reveló un defecto real previo: requeueLegacyLeadRows casteaba workspace/contact sin guardas y abortaba todo el flusher.2d792ca protege ambos casts con CASE, sin borrar filas ni enviar inválidas; pruebas rojas2/2→verdes2/2, sweep4/4 y proyección17/17. Workspace inválido puede quedar leased hasta vencer; no se promete reparación ni dead_letter inmediato. Se creó otro clúster nuevo con 19 migraciones/seed/search_path correcto/cola 0/NOLOGIN para la global final.

10. Compilación Next: el primer intento con dependencias compartidas por symlink fue rechazado por el límite de filesystem de Turbopack. Se clonaron las dependencias ya instaladas localmente (sin instalación ni cambios de versión); otro intento encontró bindEPERM enCSS. Un probe efímero127.0.0.1 bajo el mismo contexto permitió bind y cierre. Se preservó la caché.next y se repitió el mismo bundler fuera del sandbox en la copia aislada: build predeterminado16.3.0 aprobado, compila en7.2s y termina TypeScript/prerender42/42. Sin .env/.vercel ni API keys, DB local inaccesible, telemetría desactivada y ninguna publicación. El snapshot original preparado permanece intacto; el build escribió sólo en su segunda copia.

## Límites y bloqueos externos

No se exportaron las32 charlas reales: no se proporcionó una conexión dedicada de lectura autorizada para esta ejecución. El simulador offline se validó con sintéticos;36unitarias y8integraciones focales anteriores se incluyen en las globales correspondientes. No hubo juez externo ni llamadas al modelo. La comparación de guardas no certifica personalidad ni naturalidad comercial.

N-1 sobre esquemaN no significa compatibilidad Botpress/backend mixtos. El bot viejo rechaza payment_requirements y el backend viejo rechaza soporte/Zelle nuevos. El [runbook](../../runbooks/consolidacion-emma-2026-12-15.md) exige pausa durable coordinada y bloquea rollout si no puede preservarse captura y drenar procesamiento sin cuarentenas nuevas.

Zelle sigue apagado; Central debe aprobar el contrato remoto. Stripe live/fin de cuotas, plantillas Meta, Xendra/Retell/Orbun, backups, cron único y pendientes financierosP3 continúan explícitos en matriz/runbook. La verificación local no los sustituye.


## Fuentes de release

[fuentes-preparadas.json](fuentes-preparadas.json) registra base, instrumentación, hash del manifest e inventario verificado de3.722 archivos. Directorio local: ~/auditoria-studyx/consolidacion-15dic/release-preparada-2d792ca. La preparación y el build Next no publicaron nada. Las fuentes Botpress instrumentadas pasaron TSC aparte. **No se construyó bundle ADK**: el CLI normal puede consultar npm/autenticación/APIs y no ofrece build--offline; la publicación/compilación ADK queda en el procedimiento autorizado de Lucas. TSC instrumentado y discovery SDK no sustituyen ese bundle ni la aceptación de sus servicios externos.


Revisión final: [architect](revision-architect.md), aprobada para entrega Git. Procesos propios de pruebas/build restantes: 0. Clústeres locales 55432–55435 detenidos sin conexiones, con sus datos conservados; los antiguos 55441–55444 no se tocaron.
