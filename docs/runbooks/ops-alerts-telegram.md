# Alertas operativas por Telegram

El cron `/api/cron/ops-alerts` (cada minuto, `CRON_SECRET`) revisa la preparación del canal directo de WhatsApp y las obligaciones abiertas (`studyx_private.ops_obligations`, p. ej. `payments_checkout_stuck`, `support_hold_stale`) y envía un solo mensaje de Telegram con nombres técnicos y conteos. Sin datos de contactos ni valores de configuración. Repite una misma alerta como máximo cada 30 minutos.

## Variables necesarias

| Variable | Qué es |
| --- | --- |
| `OPS_ALERT_TELEGRAM_BOT_TOKEN` | Token del bot que envía las alertas. |
| `OPS_ALERT_TELEGRAM_CHAT_ID` | Identificador del chat o grupo del equipo que las recibe. |

Ambas son obligatorias a la vez. No hay valores por defecto y este repositorio no crea bots ni envía mensajes de prueba: las crea y carga el dueño en Vercel (Production).

## Qué pasa si faltan

El cron no falla ni envía nada: responde 200 con `{ configured: false, alerts: 0, sent: 0, missing: [...] }` y registra en cada corrida un único `ops_alerts_unconfigured` (nivel warn) con los nombres que faltan. Buscar ese evento en los logs: significa que NADIE está siendo avisado de incidentes, incluidas las retenciones de soporte abiertas hace más de 3 días.

Una variable en blanco cuenta como ausente.

## Verificación tras configurar

1. Esperar una corrida del cron y comprobar que `ops_alerts_unconfigured` dejó de aparecer y la respuesta trae `configured: true`.
2. Si hay obligaciones abiertas llega un mensaje `StudyX ops`; si Telegram responde con error se registra `ops.alerts_send_failed` y se reintenta en la corrida siguiente.
