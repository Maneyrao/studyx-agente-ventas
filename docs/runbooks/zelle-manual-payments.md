# Zelle manual payments — activation blocked

Keep `STUDYX_ZELLE_ENABLED=false`. Local verification does not authorize production activation. The remote Central owner must first approve provider `zelle` and its reference contract; local enum acceptance is not remote proof. The coordinator must also integrate/review the support hold gates, shared contact gate and the final brain v229 / canonical v135 artifact before activation.

## Configuration when those blockers are cleared

- `PAYMENT_LINK_ENVIRONMENT`: explicitly `test` or `live`. Missing/invalid disables capability; the ledger never defaults to test.
- `STUDYX_ZELLE_ENABLED`: false by default. Enable only after explicit rollout authorization.
- `ZELLE_CONFIRM_SECRET`: private operator confirmation code, separate from the one-use link token.
- `ZELLE_CONFIRM_BASE_URL`: intended HTTPS origin only, without path/query/credentials. No fallback hostname.
- `RESEND_API_KEY`, `ZELLE_NOTIFY_EMAIL`, `ZELLE_NOTIFY_FROM`: mandatory primary email channel. Configure the owner-authorized operator recipient through these variables; no notification address is invented by the model.
- Optional `OPS_ALERT_TELEGRAM_BOT_TOKEN` and `OPS_ALERT_TELEGRAM_CHAT_ID`: secondary copy and ops alerts, never a replacement for primary email.

Changing local or deployment configuration and sending a live test are separate authorized operations; this implementation did neither.

## Conversation and ledger

Zelle is one payment of USD 360 to `info@studyxacademia.com`. The model only proposes a canonical course, one_time and literal customer channel-selection evidence; the backend appends fixed instructions. There is no Zelle installment plan, discount, model-authored bank recipient or URL. Full name and a customer-written WhatsApp email with real provider-message provenance are required; pending corrections and identity changes in the current turn prevent instructions.

The customer must explicitly select Zelle; a negative or informational mention does not select it. Rejection does not automatically send Stripe. A later explicit Stripe choice uses the existing replacement boundary. Repeated Zelle requests reuse the same open sale/payment and sealed bonus snapshot, after rechecking scope, environment, financial state and contact proof. Revised registration email uses the existing checkout replacement primitive; resending a previously delivered instruction requires an explicit request.

A customer's report or receipt is only `customer_reported`: audit records the actual inbound message id, provider message id and available media reference. Reports are scoped to the current selected sale/conversation family and cannot mark every payment belonging to a contact. They never set paid or create enrollment. Notification is durable/idempotent; its existing retry, token and uncertain-Telegram logic remains unchanged.

The operator opens `/api/zelle/confirm?t=...`: GET does not pay. POST requires the token, private confirmation code, bank verification and a unique bank reference. Only that authenticated transaction records paid, consumes the token and queues fulfillment atomically. Duplicate/concurrent confirmation, rejected claims, superseded checkouts and failures after the paid event retain the existing safety boundaries. The ledger reserves no customer access before verification.

If a notification is uncertain or exhausted, use the stored ops/reconciliation evidence. Do not create a replacement token or send another transfer instruction to compensate for unknown delivery. Recheck the actual bank credit before any confirmation.

## Required consolidated checks

Run the Zelle ledger tests, conversation capture/drain test, contact/support hold checks and both TypeScript/lint gates against a disposable loopback database with intercepted fetch. Keep secrets and outputs containing customer data out of git. No database migration or config change should be applied remotely by this runbook without the separately authorized rollout.
