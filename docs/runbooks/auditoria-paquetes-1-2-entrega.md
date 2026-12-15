# Entrega — arreglos de la auditoría (paquetes 1 y 2)

Rama: `claude/auditoria-paquetes-1-2` (sobre `main` `f9d6183`). Fork: `personal` (Maneyrao/studyx-agente-ventas).
Origen: auditorías cruzadas de Claude y Codex del 14-dic (`~/auditoria-studyx/cruce-claude-codex.md`).
Todo pasó por revisión de `architect` (plan y rama final). No se tocó producción.

## Qué cambia

### Plata y credenciales
| ID | Antes | Ahora |
|---|---|---|
| X-01 | Un corte a mitad del webhook de Stripe (Payment Link) dejaba el pago cobrado e ignorado, sin alta | El replay completa el attachment y el pago llega a `paid` + alta. Detector de pagos ya rotos: `scripts/detect-stuck-creating-checkout.mts` (solo lectura, `DETECT_DATABASE_URL`). **Reenviar el evento desde Stripe NO repara un pago ya roto** (el evento quedó `ignored` y se deduplica); la reparación soportada es `scripts/repair-stuck-creating-checkout.mts` (ver «Reparar pagos ya atascados») |
| X-02 | La contraseña inicial de la Central viajaba a DeepSeek en el historial | Se redacta en lectura en todo lo que va al modelo. Lo que recibe el alumno no cambia. Detector: `scripts/detect-model-secret-leaks.sql` |
| C-07 | Aviso de acceso en `ambiguous` para siempre | Reconciliador cada minuto: `sent` si hay evidencia; reencola si nunca salió (sin doble envío); si no, `needs_review` + alerta |
| C-06 | Pago con ventana de 24 h cerrada: bucle infinito | Reintenta cada 10 min; a las 24 h, `needs_template` + alerta (envío manual hasta tener plantilla) |
| C-22 | La venta podía no llegar a Sheets | Barrido cada 5 min de pagos `paid` sin proyectar (respeta reconciliación) |

### Canal de WhatsApp
| ID | Antes | Ahora |
|---|---|---|
| C-02 | La cola recorría toda la historia en cada toma (crece con el tiempo) | Solo mira capturas sin job (índice parcial). 50k filas: 155–200 ms → ~3 ms; cuarentena 33 ms → <0,5 ms |
| C-18 | Cada aviso de estado lanzaba un procesamiento de 45 s | Mensajes: 45 s; avisos de estado: 10 s (llamadas y bonus no esperan al cron) |
| C-20 | Un ítem malformado tiraba todo el webhook | Se descarta solo el ítem (log con conteo) y se captura el resto |
| C-08 | Envío incierto: el siguiente mensaje del lead se perdía | El turno espera (máx. 15 min) y después queda retenido con motivo; timeout marcado `WHATSAPP_SEND_UNCONFIRMED_TIMEOUT` + alerta. No reenvía |
| C-09 | Un corte de DB de ~9 min mataba los mensajes | El deadline propio y la DB caída no cuentan como falla durante 30 min; error del claim queda logueado |
| C-14 | Llamada Xendra ambigua congelaba el chat | A los 15 min se cierra `failed`, nunca vuelve a llamar. El proveedor declara si soporta consulta por id interno: Retell sí (debe confirmar que no existe → `XENDRA_AMBIGUOUS_EXPIRED`); Xendra **no** (su consulta siempre devuelve null y no prueba nada) → exige además que la llamada no tenga ningún `call_event` en la ventana (→ `AMBIGUOUS_NO_EVENTS_EXPIRED`, log «sin eventos en N min»). Un evento tardío que llegue después se registra pero no reabre la llamada: si la llamada existió igual, se pierde la correlación. Pendiente con Xendra: que consulten por `internal_call_id` o deduplicar por él |
| C-21 | Seguimiento post-llamada dependía de `after()` | Reintento durable a los 3 min desde el cron |

### Operación
| ID | Ahora |
|---|---|
| C-01 | Scope JSON inválido: log `config.invalid` y readiness 503; la cuarentena queda con motivo `CONFIG_INVALID` y se libera con `studyx_private.whatsapp_release_quarantine(...)` (dry-run por defecto, solo service_role, <24 h, audita) |
| C-03 | Cron `/api/cron/ops-alerts` cada 2 min → Telegram, con dedupe de 30 min. `logger.error` → `console.error` |
| C-04 | Readiness verifica que existan las funciones/tablas que el código usa (503 si falta una migración) |
| C-34 | Heartbeat de `whatsapp-recovery` (503 si lleva más de 5 min sin correr) |
| obligaciones | `studyx_private.ops_obligations()` cuenta: turnos viejos/dead/retenidos, cuarentenas, system jobs, postventa ambigua/needs_review/needs_template, altas en dead_letter, pagos trabados, envíos inciertos, llamadas vencidas |
| C-11 | `scripts/diagnose-whatsapp-contact.mts --phone` (solo lectura, `DIAGNOSE_DATABASE_URL` explícita, sin cuerpos de mensaje) |
| C-32 | Lint en verde |

## Deploy — en este orden

### 0. Antes (solo lectura, en producción)
```sql
SELECT count(*) FROM studyx_private.whatsapp_webhook_inbox;   -- tamaño del backfill de 030001
```
Correr `scripts/detect-model-secret-leaks.sql` y `scripts/detect-stuck-creating-checkout.mts` y anotar resultados.

### 1. Migraciones (ANTES que el código; horario tranquilo)
1. `20261215010001_payment_requires_reconciliation`
2. `20261215020001_post_sale_ambiguous_reconcile`
3. `20261215030001_whatsapp_claim_unjobbed_index` — recorre todo el inbox una vez; `lock_timeout 5s` hace que falle rápido en vez de trabar el webhook: si falla por lock, reintentar
4. `20261215030002_whatsapp_uncertain_waiting_cap`
5. `20261215040001_whatsapp_release_quarantine`
6. `20261215040002_ops_obligations`
7. `20261215050001_ops_obligations_v2`
8. `20261215050002_bound_public_quarantine`

El código viejo funciona contra el esquema nuevo. El código nuevo **no** contra el esquema viejo.

### 2. Variables nuevas en Vercel
| Variable | Obligatoria | Nota |
|---|---|---|
| `OPS_ALERT_TELEGRAM_BOT_TOKEN` | Para alertas | Sin ella, el cron de alertas no hace nada |
| `OPS_ALERT_TELEGRAM_CHAT_ID` | Para alertas | Grupo del equipo |
| `XENDRA_AMBIGUOUS_EXPIRY_MINUTES` | No | Default 15 |

### 3. Deploy del código
- El primer minuto la readiness da 503 (`CRON_WHATSAPP_RECOVERY_NEVER_RAN`) hasta que corre el cron: es esperado.
- Verificar después: `GET /api/ready/whatsapp` → 200; obligaciones en 0 o explicadas.

### 4. Después
- Primer barrido del reconciliador de postventa: va a resolver o pasar a `needs_review` los `ambiguous` viejos. Revisar los `needs_review`.
- **Rotar `CENTRAL_CARGA_INITIAL_PASSWORD`** (es global y ya viajó al modelo). Conviene 6+ caracteres: más cortos se redactan solo como palabra suelta.

### Reparar pagos ya atascados (X-01) — después del deploy del código
1. Detectar (solo lectura): `DETECT_DATABASE_URL=... npx tsx scripts/detect-stuck-creating-checkout.mts`.
2. Verificar cada cobro en el panel de Stripe (sesión `provider_session_id`, estado `paid`, monto).
3. Dry-run (por defecto, no escribe): `REPAIR_DATABASE_URL=... npx tsx scripts/repair-stuck-creating-checkout.mts --allow-remote [--payment-id <uuid>]`. Usa SOLO `REPAIR_DATABASE_URL` (nunca `DATABASE_URL`) y rechaza hosts no locales sin `--allow-remote`. No llama a Stripe: verifica contra el evento `paid` ya guardado (misma sesión, `payment_status=paid`; el monto ya coincidió al guardarlo como `paid`, uno que no coincidía queda como `checkout_amount_mismatch` y no es candidato).
4. Aplicar: mismo comando con `--apply`. Registra `repair:<event_id>:attach` y `repair:<event_id>` (auditoría en el `payload`: evento origen, operador, fecha) por el mismo reductor: `creating_checkout→pending→paid` y UN `fulfillment_jobs`. Es idempotente; un pago con suplantación/caso de conciliación o con otro pago `paid` de la misma venta se omite (`skip`) y va a revisión manual.
5. Luego la proyección a Sheets y la postventa las toma el barrido (pagos `paid` recientes); si el pago es más viejo que 48 h, proyectarlo a mano.

## Cambios de comportamiento a conocer
- `needs_template` y `held` tras 15 min son terminales: antes las credenciales salían solas al reabrirse la ventana; ahora avisa y hace falta una persona.
- Webhook con un ítem inválido responde 200: Meta ya no lo reintenta (queda conteo en el log).
- La cuarentena ya no re-evalúa jobs pendientes de más de 24 h.

## Quedó fuera (paquete 3, cuando toque)
- Antes de prender `STUDYX_LANE_*`: X-03 (cierre del ledger de system jobs) y X-05 (reparto mensajes/recordatorios).
- Antes de una segunda línea: X-04 (identidad por línea), C-15 (mutex por contacto), `DB_POOL_MAX` medido.
- Reembolsos y disputas (C-23), varias sesiones Stripe por pago (X-06), plantilla de acceso fuera de ventana (C-06 de fondo), BSUID (C-10).
- Notas menores del architect: seguimiento post-llamada en `skip` se reprocesa cada minuto 24 h (carga, sin doble envío); `contacts.summary` viejo podría tener el secreto (el detector lo cuenta).
