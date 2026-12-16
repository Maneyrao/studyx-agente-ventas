> REEMPLAZADO en la copia del piloto. No ejecutar ni vincular un contacto de Sigma. Ver ../activacion-7602/README.md.

# Piloto 7602 -- orden de activacion

Nada de esto esta ejecutado. Cada paso tiene responsable y una condicion de salida. No saltar pasos ni cambiar el orden:
el orden es lo que impide que el piloto toque la linea de produccion.

Valores reales (WABA, phone_number_id, telefono completo del 4497, tokens) solo en la terminal de quien los tiene; este repo
solo lleva placeholders: `<WABA_PILOTO>`, `<PHONE_ID_PILOTO>`, `<PHONE_ID_PROD>`, `<E164_4497>`, `<DOMINIO_PILOTO>`.

## 0. Prerrequisitos (dueno / Lucas)

- Rama con el codigo a desplegar ya en `main` (o en la rama que Lucas designe): `claude/stabilization-7602` y, si se quiere,
  `claude/hotfix-message-order` (trae `20261217030001`).
- Decision sobre los crons (riesgo R1/R2 en 02-vercel-env.md): el proyecto es Hobby (solo crons diarios) y el `vercel.json` de esta
  rama define 13 crons, casi todos por minuto. Opciones: (a) plan Pro; (b) rama de despliegue `claude/piloto-7602-deploy` = la rama
  mas UN commit que deja en `vercel.json` solo los 3 crons diarios que el piloto tiene hoy y NO incluye `call-appointments`.
  Este paquete no toca `vercel.json`. Con (b) no hay recuperacion por minuto: ver paso 4, "turno trabado".
- Confirmar con Lucas que en produccion `STUDYX_LEGACY_ROUTES_OWNER` no es `false`.

## 1. Lucas: migraciones + registro de la linea

1. Mergear la rama y aplicar, en orden, sobre la base compartida: `20261217010001_whatsapp_claim_takeover.sql`,
   `20261217010002_turn_attempt_diagnostics.sql`, `20261217010003_whatsapp_v2_execution_grants.sql`
   (y `20261217030001` si se integra el hotfix de orden). Son aditivas: el codigo de produccion actual sigue funcionando.
   (En esta rama tambien existe `20261217020001_payment_requires_reconciliation_hardening.sql`; confirmar si va en el mismo paso.)
2. Con un rol administrador (no `orchestrator_role`), correr UNA vez `01-lucas-sql.sql`:
   ```sh
   psql "$ADMIN_DATABASE_URL" -v pilot_waba_id=<WABA_PILOTO> -v pilot_phone_number_id=<PHONE_ID_PILOTO> \
        -v participant_e164=<E164_4497> -f docs/runbooks/piloto-7602/01-lucas-sql.sql
   ```
   Si el 4497 nunca hablo con produccion, se puede omitir `participant_e164` (el codigo crea el contacto en la primera captura).
   Si ya existe como contacto, hay que pasarlo (o el turno queda retenido); eso reutiliza ese contacto (decision del dueno).
3. Entregar al dueno las dos salidas del SQL: `workspace_uuid_para_scope_json` y `revision_para_EXPECTED_ROUTE_REVISION`.
   Verificar que la fila de produccion (WABA 285693..., phone 130054...) sigue en `meta`, revision 3 (el SQL ya lo asegura y aborta si no).
- Salida: `COMMIT` sin errores; la ruta del piloto aparece `meta`.

## 2. Claude: cargar env y desplegar (despues del paso 1)

1. Cargar las variables de `02-vercel-env.md` en el proyecto `studyx-emma-piloto-7602` (secretos: los pega el dueno; Claude solo
   escribe los no secretos). Orden dentro del paso: bloque E del documento, con `DATABASE_URL` al final.
2. Borrar las variables marcadas **BORRAR**.
3. Desplegar la rama de despliegue en el piloto. No tocar el proyecto de produccion.
4. Comprobar (aun sin Meta apuntando al piloto):
   ```sh
   curl -s https://<DOMINIO_PILOTO>/api/health            # 200 (liveness)
   curl -s https://<DOMINIO_PILOTO>/api/ready             # 200 (config + base)
   curl -s -H "Authorization: Bearer $CRON_SECRET_PILOTO" https://<DOMINIO_PILOTO>/api/ready/whatsapp
   ```
   Esperado en `/api/ready/whatsapp`: `direct_schema`, `schema_objects`, `direct_route`, `channel_scope`, `plannerless_model`,
   `meta_configuration`, `base_configuration`, `channel_enabled` en verde. Es un 503 si falta una migracion (nombra cual).
   `cron_whatsapp_recovery` puede verse verde por el latido de produccion (riesgo R3): no es evidencia del piloto.
- Salida: readiness verde y ningun error de `config.invalid` en los logs.

## 3. Dueno: apuntar Meta al piloto

Solo despues del paso 2. Un unico cambio, acotado a la app Meta del 7602 (no a la app de produccion):

1. Webhook de la app/WABA del piloto: URL `https://<DOMINIO_PILOTO>/api/webhooks/whatsapp`
   (`src/app/api/webhooks/whatsapp/route.ts`), verify token = `WHATSAPP_CLOUD_WEBHOOK_VERIFY_TOKEN` del piloto.
2. Suscribir el campo `messages` de la WABA del piloto.
3. Si es posible, probar el challenge antes de guardar, sin imprimir el token:
   ```sh
   curl -s "https://<DOMINIO_PILOTO>/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=$VERIFY_TOKEN_PILOTO&hub.challenge=ping"   # responde: ping
   ```
   404 = captura apagada; 503 = configuracion incompleta; 403 = token distinto.
- No cambiar ni mirar la configuracion de la app/WABA de produccion.

## 4. Verificacion (dueno + Claude, solo lectura en la base)

1. Desde el 4497 (numero completo configurado en el scope), mandar "hola" al numero del piloto.
2. En 1 a 2 minutos debe llegar una respuesta de Emma al 4497.
3. Con un usuario de solo lectura:
   ```sh
   psql "$READONLY_DATABASE_URL" -v pilot_waba_id=<WABA_PILOTO> -v pilot_phone_number_id=<PHONE_ID_PILOTO> \
        -v prod_phone_number_id=<PHONE_ID_PROD> -f docs/runbooks/piloto-7602/04-verify-readonly.sql
   ```
   Esperado: (2) una captura `elegible=t`, sin cuarentena, job `completed`; (3) una salida con `tiene_id_meta=t`;
   (4) un intento `confirmed`; (1) revision de produccion sin cambio; (5) sin filas nuevas atribuibles al piloto.
4. Desde OTRO numero, mandar un mensaje al numero del piloto: NO debe haber respuesta. En (2) aparece una captura
   `elegible=f` con `PILOT_CAPTURE_SCOPE`, sin job, y en (3) no hay salida nueva.
5. Turno trabado / sin respuesta tras 2 minutos (sin cron por minuto): revisar (2); si el job sigue `pending`/`leased`,
   disparar a mano el drenado: `curl -H "Authorization: Bearer $CRON_SECRET_PILOTO" https://<DOMINIO_PILOTO>/api/cron/whatsapp-recovery`.
   Si hay captura `PILOT_CAPTURE_SCOPE` para el 4497: el scope esta mal (telefono completo, flags). Si no hay captura: Meta no llega
   (webhook/suscripcion). Si hay `DIRECT_IDENTITY_UNRESOLVED` en logs: falta el enlace de contacto (paso 1.2).
6. No probar pagos, llamadas, post-venta ni seguimientos en esta ventana (`allowedEffects` solo `turn/message/media`).
- Si algo contesta a un destinatario ajeno, o hay dos respuestas, o aparece actividad en la linea de produccion: pasar a rollback.

## 5. Rollback (orden de menor a mayor)

1. **Cortar la entrada (dueno):** quitar el webhook/suscripcion del piloto en Meta. Es inmediato y no toca produccion.
2. **Cortar el codigo (Claude):** en Vercel, promover el deploy anterior del piloto (instant rollback) o poner
   `STUDYX_WHATSAPP_DIRECT_ENABLED=false` y redesplegar. Con `false` las capturas nuevas quedan en cuarentena, no se responden.
   Si el deploy anterior usa otra `DATABASE_URL`, restaurar esa variable en el mismo paso.
3. **Cortar la linea en la base (Lucas, solo si hace falta):** no se borra nada; se pausa la ruta con la funcion oficial
   (usar la revision que muestre la consulta (1) de `04-verify-readonly.sql`):
   ```sql
   SELECT * FROM studyx_private.whatsapp_route_change(
     '<WORKSPACE_UUID>'::uuid, '<WABA_PILOTO>', '<PHONE_ID_PILOTO>', <REVISION_ACTUAL>::bigint, 'paused');
   ```
   Con `paused` el piloto no reclama (el claim exige `owner='meta'`) ni envia. NO borrar la fila de `whatsapp_routes` ni de
   `whatsapp_route_history` (el historial hace que la baja falle cerrado) y no tocar la fila de produccion.
4. Los contactos/hilos creados por el piloto quedan (son datos validos). Las migraciones no se revierten: son aditivas.
5. Despues de un rollback, el `STUDYX_WHATSAPP_EXPECTED_ROUTE_REVISION` del proximo intento debe actualizarse a la revision nueva.
