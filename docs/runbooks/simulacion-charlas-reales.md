# Replay local: evidencia sintética y conversaciones pendientes

Estas herramientas prueban el mecanismo capture → drain → motor → transporte interceptado y las guardas factuales. Una respuesta fija no mide personalidad, naturalidad, conversión ni aceptación de las 32 conversaciones reales.

## Estado y límites

- El valor predeterminado del CLI es **stub offline**, sin clave de proveedor ni red de modelo. El fixture por defecto es `tests/fixtures/replay-synthetic-2-conversations.json`, versionado y sintético.
- Datos exportados reales se marcan `source=real_export`, `privacy_review=required`: siempre bloqueados para modelo/juez externos. Fixtures sin procedencia comprobada también quedan bloqueados. No basta escribir `synthetic` en el JSON: se comprueban los hashes exactos de las conversaciones sintéticas versionadas.
- Una ejecución externa futura requiere `--live-model --max-model-calls N`, entero entre 1 y 16, y contenido sintético aprobado. Cada intento consume presupuesto antes de llamar, también si el proveedor falla. `--judge` está deshabilitado completamente hasta revisión de privacidad/procedencia de los resultados: un fixture sintético no certifica textos arbitrarios de un archivo de replay. **No se hicieron llamadas reales de modelo ni juez en esta tarea.**
- El coordinador confirmó por consulta pública de health que el SHA de producción era `f9d618382f21ac0e1086da4f8b8988d781bd86cd`. Es la referencia factual de baseline; no se exportó producción. Las 32 conversaciones quedan pendientes de DSN sólo lectura autorizado y revisión de privacidad; no hay evaluación natural ni resultados reales que afirmar.

## Base local

Sólo puertos desechables **55432–55435**. Para esta tarea se usa exclusivamente **55435**. No detener, borrar ni reutilizar un cluster ajeno o con pruebas activas.

```bash
LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 bash scripts/pg-native-up.sh 55435 --seed
```

El runner nativo del coordinador fija UTF8 explícitamente; preservar esa corrección. No usar 55445/55446 ni ampliar el allowlist. El seed incluye workspace/catálogo para el replay. Nunca cargar `.env.local`: el guard rechaza DATABASE_URL remoto, protocolos ajenos a PostgreSQL y parámetros de conexión que puedan alterar el destino. Sólo loopback, puertos aprobados y links sintéticos. Credenciales Meta/WhatsApp, Xendra/Retell, Resend, Central, Stripe, Telegram, Sheets y proveedores alternativos presentes abortan antes de importar/ejecutar servicios. La credencial ficticia del transporte interceptado se inserta después de esa comprobación y el entorno se restaura al terminar.

## Exportación sólo lectura (pendiente para datos reales)

```bash
EXPORT_DATABASE_URL='<DSN autorizado>' node --import tsx scripts/export-conversations-readonly.mts \
  --exclude-phone-suffix 4497 --out .eval/fixtures/charlas-locales.json
```

Durante esta tarea ejecutar sólo contra PostgreSQL local con filas sintéticas. El export lee exclusivamente `EXPORT_DATABASE_URL`, sin `.env`, y no imprime DSN ni mensajes de error del servidor. `BEGIN READ ONLY`, timeout de20s y `SHOW transaction_read_only=on` antes de cualquier SELECT; si no está read-only, aborta. Las pruebas comprueban que escribir falla y que no cambian contadores de filas.

Ventana inclusiva de días 11–13 diciembre, zona America/New_York, hilos WhatsApp Cloud. Incluye historial previo hasta el fin de la ventana. El filtro de canal debe revisarse antes de comparar con las32 conversaciones; puede dejar fuera hilos Botpress.

El resultado es **pseudonimizado, no anonimizado**: IDs aleatorios sin prefijo UUID original, sin `telefono_final`, y sin teléfono/correo personal en texto. Nombres y apellidos conocidos de `contacts.name` y perfil se leen sólo dentro de la transacción read-only y se sustituyen en texto. Los mensajes que nombran credenciales/clave/contraseña/token o contienen tokens conocidos se reemplazan íntegros; no se exporta configuración ni metadatos de acceso. Se conservan canales oficiales para detectar números comerciales erróneos. `support_issue_open` es una anotación de los casos auditados, sin conservar sus cuatro dígitos. Los nombres libres, direcciones y otros identificadores no presentes en el perfil pueden subsistir: por eso toda exportación real exige revisión y no puede salir hacia modelo/juez. La sustitución de una frase sensible reduce fidelidad del replay; conservar esa limitación.

Los resultados se escriben sólo dentro de `.eval/`, ignorado por git. No adjuntar exportaciones a PR, reporte público o chat externo.

## Replay offline

```bash
env -i PATH="$PATH" DATABASE_URL=postgresql://postgres@127.0.0.1:55435/studyx_test \
  node --import tsx scripts/replay-real-conversations.ts --label candidato-stub --limit 1
# Añadir --full para continuidad; --reps N y --conversations id1,id2 filtran la muestra.
```

Modo prefijo: cada inbound se procesa sobre historial original anterior, aislado por contacto sintético. Modo full: un chat conserva respuestas nuevas del candidato. Los textos no-texto se reinyectan como texto; no prueba interpretación de medios. El presupuesto de llamadas limita intentos de modelo externos, no tiempo de procesamiento local; cada turno espera la ventana real de lote.

`fetch` intercepta Meta como salida simulada. Sólo HTTPS exacto `api.deepseek.com/responses` podría reenviarse con activación y presupuesto externos válidos; cualquier otro host, ruta, credencial URL o query se rechaza. Offline usa el stub incluso si existe una clave de proveedor. El reporte registra `model_mode=stub` y no puede presentarse como ejecución de DeepSeek.

## Baseline factual sin modificar ref-main

Para comparar las tres guardas (`hard-claims`, `operational-promise-guard`, `call-dispatch-claim`), copiar su fuente con `git show f9d6183:<ruta>` a `.eval/sim-validation/` e importarla junto a la fuente candidata mediante `node --import tsx`. Registrar SHA base, SHA del checkout candidato y hashes de las tres fuentes. Sólo se comparan frases sintéticas deterministas: no es el runtime completo N-1 ni personalidad. No copiar herramientas ni hacer checkout/merge sobre ref-main. El coordinador valida por separado el subset N-1/esquema N.

## Puntaje local

```bash
node --import tsx scripts/score-replay.ts --fixture tests/fixtures/replay-synthetic-2-conversations.json \
  --candidate candidato-stub --baseline baseline-stub --fail-on-regression
```

Comparación exige mismos conversation/turn/rep/mode; cobertura distinta o duplicada aborta. Las heurísticas muestran evidencia por respuesta y no prueban verdad comercial ni calidad de venta. `--judge` aborta siempre con `JUDGE_DISABLED_PENDING_PRIVACY_REVIEW`, antes de cualquier fetch, incluso con fixture sintético y presupuesto. No hay juez externo habilitable en esta entrega.

## Verificación

```bash
npx vitest run tests/unit/scripts/{conversation-export,eval-isolation,replay-engine,replay-report,replay-scoring}.test.ts
TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55435/studyx_test npx vitest run --config vitest.integration.config.mts \
  tests/integration/export-conversations-readonly.test.ts tests/integration/replay-real-conversations.test.ts
```

Los fixtures son sintéticos y los proveedores están interceptados. Una pasada verde prueba aislamiento, exportación sólo lectura e historial prefijo/full; no reemplaza evaluación con modelo real y datos revisados.
