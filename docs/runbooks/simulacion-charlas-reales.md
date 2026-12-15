# Simulación de las 32 conversaciones reales (11-13 dic)

Herramientas para medir regresiones de un prompt/backend candidato contra las conversaciones reales, sin tocar producción.

| Pieza | Archivo |
|---|---|
| Export de solo lectura | `scripts/export-conversations-readonly.mts` (+ `scripts/lib/conversation-export.ts`) |
| Replay | `scripts/replay-real-conversations.ts` (+ `scripts/lib/replay-engine.ts`) |
| Puntaje y reporte | `scripts/score-replay.ts` (+ `scripts/lib/replay-scoring.ts`, `scripts/lib/replay-report.ts`) |

Todo lo generado vive en `/.eval/` (ignorado por git, verificado con `git check-ignore .eval/x`).

## 0. Base local desechable

```bash
LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 bash scripts/pg-native-up.sh 55445 --seed
# Con LC_ALL=C el cluster queda en SQL_ASCII y la migración 20261208010006 falla.
```

`--seed` es obligatorio para el replay: carga el workspace `studyx` y el catálogo real de cursos. Para correr dos replays en paralelo usar un segundo cluster en `55446`.
Esta rama agrega 55445 y 55446 a los puertos permitidos (`scripts/pg-native-up.sh`, `tests/helpers/db.ts`, `scripts/lib/eval-isolation.ts`). Bajar al terminar: `bash scripts/pg-native-down.sh 55445`.

## 1. Export (lo corre el coordinador, una vez)

```bash
EXPORT_DATABASE_URL='<url de solo lectura>' \
  npx tsx scripts/export-conversations-readonly.mts --exclude-phone-suffix 4497
# salida: .eval/fixtures/charlas-11-13dic.json  (otro destino: --out ruta)
```

Garantías (cubiertas por `tests/integration/export-conversations-readonly.test.ts`):

- Lee solo `EXPORT_DATABASE_URL`; nunca `DATABASE_URL` ni `.env*`. No imprime la URL.
- `BEGIN READ ONLY` + `SET LOCAL statement_timeout='20s'` + `SHOW transaction_read_only` = `on`; si no, aborta con `ExportAbortError` antes de cualquier SELECT.
- Ventana 2026-12-11 00:00 a 2026-12-13 23:59 hora America/New_York; solo conversaciones cuyo hilo es `channel_threads.provider='whatsapp_cloud'` (WhatsApp directo a Meta). Se exportan todos los mensajes de esas conversaciones hasta el fin de la ventana.
- `--exclude-phone-suffix` repetible. Cada conversación sale como `{id (8 primeros del uuid), telefono_final (4), day, messages[{direction,text,created_at,message_type}]}`; el `id` coincide con el campo `conversacion` de `analisis-charlas-emma-11-13dic.json`.
- Enmascara teléfonos (`[TEL]`) y correos (`[EMAIL]`) dentro del texto. Se dejan visibles los 3 canales oficiales y los correos `@studyxacademia.com`, porque el puntaje necesita ver `4372` y los canales. Nombres propios no se enmascaran.
- Supuesto a revisar antes de ejecutar: el filtro de "canal directo" usa `conversations.channel_thread_id -> channel_threads.provider='whatsapp_cloud'`. Si alguna charla del 11-13 se atendió por Botpress quedaría fuera; verificar que salgan 32 (más los excluidos) y comparar `id` con el JSON del informe.

## 2. Replay

Se ejecuta DESDE el worktree a evaluar, con el mismo fixture:

```bash
export DATABASE_URL=postgresql://postgres@127.0.0.1:55445/studyx_test   # cluster desechable, nunca producción
export DEEPSEEK_API_KEY=...                                              # solo de sesión, no se escribe en archivos
unset STRIPE_SECRET_KEY TELEGRAM_BOT_TOKEN RETELL_API_KEY GOOGLE_SHEETS_PRIVATE_KEY   # el guard aborta si están
FIX="/Users/tmaneyro22/Documents/AGENTE IA/wt-consol/sim/.eval/fixtures/charlas-11-13dic.json"

# baseline (main de referencia)
cd "/Users/tmaneyro22/Documents/AGENTE IA/wt-consol/ref-main"
npx tsx scripts/replay-real-conversations.ts --fixture "$FIX" --label baseline 2>/dev/null | grep '^\['
# candidato
cd <worktree candidato>
npx tsx scripts/replay-real-conversations.ts --fixture "$FIX" --label candidato 2>/dev/null | grep '^\['
```

El replay corre desde `scripts/` del checkout donde se lo invoca, así que el worktree de referencia necesita tener estos scripts (traerlos con `git checkout claude/simulacion-32-charlas -- scripts/replay-real-conversations.ts scripts/lib/replay-engine.ts scripts/lib/conversation-export.ts scripts/lib/eval-isolation.ts` o mergear la rama). Cada checkout usa su propio prompt, cerebro y backend. Los `--label` salen en `.eval/replay/<label>/` del checkout donde se corrió: copiar o enlazar ambos directorios a un mismo `.eval/replay/` antes de puntuar.

Opciones: `--full` (charla completa: las respuestas del candidato pasan a ser el historial; mide continuidad), `--limit N`, `--conversations 18cd4784,61ace457` (prefijos de id), `--reps N`, `--fixture`, `--stub-model` (respuesta fija; solo prueba la cañería, no llama a DeepSeek).

Qué hace:

- Modo por defecto (prefijo): por cada conversación y cada turno inbound t (racha de mensajes del cliente) siembra en la base local el historial ORIGINAL previo (contacto, hilo, identidad, conversación y mensajes con los tiempos relativos originales, desplazados para que el inbound de t ocurra "ahora"), captura el inbound y lo procesa con el motor real (`captureWhatsAppWebhookBatch` -> `drainWhatsAppInbox` -> `run-agent-a-turn`). Guarda la respuesta candidata junto a la original y la decisión (`response_type`, `business_action`, códigos de rechazo, versión de prompt).
- Cada turno espera la ventana de lote real (~5-7 s): una pasada de 32 charlas son cientos de turnos y lleva decenas de minutos; usar `--limit`/`--conversations` para iterar.
- Aislamiento: `assertIsolatedEvaluationEnvironmentV1` (DB loopback con puerto desechable, sin credenciales de efecto externo, links de pago sintéticos `pay.example.test`, `AGENT_A_BRAIN_V1_ENABLED=true`). `fetch` queda reemplazado: solo `api.deepseek.com` pasa; `graph.facebook.com` se captura como "mensaje enviado" y todo lo demás lanza `REPLAY_FORBIDDEN_EXTERNAL_TRANSPORT`. El script imprime logs JSON del backend por stdout: filtrarlos con `grep '^\['`.
- Limitaciones conocidas: los links de pago salen sintéticos; Sheets/Telegram/Stripe/Retell no existen en el entorno; los mensajes no-texto del original se reinyectan como texto.

## 3. Puntaje

```bash
npx tsx scripts/score-replay.ts --fixture "$FIX" --candidate candidato --baseline baseline [--judge] [--fail-on-regression]
# salida: .eval/replay/reporte-candidato-vs-baseline.md  (--out para otro destino)
```

Chequeos deterministas por respuesta (también sobre la respuesta real original, como referencia): `mentions_4372`, `offers_usd25`, `claims_human`, `filler_praise`, `repeats_sent_phrase`, `invented_deadline` / `invented_scarcity` (reusan `src/shared/conversation/hard-claims.ts`), `promises_contact_or_deadline`, `schedules_future_call`, `asks_surname_or_email_before_call`, `sells_to_open_issue_student` (charlas …9439 y …4597), `no_te_entendi_on_promo`, `duration_not_answered_first`, `link_without_written_email`, y extras del informe: `brusque_correction`, `denies_official_channels`, `wrong_duration_cuidador`, `empty_response`.

El reporte muestra agregado por chequeo (original / baseline / candidato), regresiones (candidato > baseline), tabla por conversación y la evidencia de cada hallazgo. `--judge` agrega un juez LLM (DeepSeek, una llamada por conversación, solo rep 1) con puntajes 1-5 de personalidad, continuidad y cierre con justificación; si falla devuelve `s/d`, nunca rompe el reporte. `--fail-on-regression` sale con código 2 si hay regresiones.

Los chequeos son heurísticos por regex: un hallazgo es una señal para revisar la evidencia, y la ausencia de hallazgos no prueba que la respuesta sea correcta.

## 4. Pruebas de estas herramientas (sin llamar a DeepSeek)

```bash
npx vitest run --config vitest.config.mts tests/unit/scripts/replay-scoring.test.ts tests/unit/scripts/replay-report.test.ts
TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55445/studyx_test npx vitest run --config vitest.integration.config.mts \
  tests/integration/export-conversations-readonly.test.ts tests/integration/replay-real-conversations.test.ts
```

El test del replay usa `tests/fixtures/replay-synthetic-2-conversations.json` con el modelo interceptado (respuesta fija) y verifica que el historial original llega al modelo en modo prefijo, que en modo completo llega la respuesta del candidato y que otro host es rechazado.
