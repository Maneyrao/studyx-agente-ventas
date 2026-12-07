# B — correcciones de integración
- Causa: postgres.js vuelve a serializar un string enlazado con cast jsonb; JSON.stringify(policy)::jsonb era JSON string y rechazaba incluso efectos permitidos.
- Se reemplazaron los cuatro adaptadores afectados por jsonbParam(db, policy); regresión SQL comprueba tanto efecto permitido como denegado y la prueba estática jsonb queda verde.
- Causa de agenda: quarantine confundía interruptor directo apagado con scope no autorizado; ahora valida siempre scope/efectos, y el interruptor pausa claim/egreso de agenda previamente legítima.
- Si el interruptor se apaga tras componer, destination conserva el trabajo con DIRECT_DISABLED y lease vigente sin consumir el envío ni transformarlo en blocked. Capturas nuevas durante pausa siguen cuarentenadas.
- Scope ausente/inválido/ajeno/efecto no permitido conserva cuarentena durable; quitar o ampliar scope no libera marcadores. No se cambió consentimiento, comercial ni Botpress.
- Sin scope ni BUSINESS_WORKSPACE_SLUG no hay consulta global ni nuevo requisito para consumidores legacy: el helper no inventa workspace y omite la cuarentena no delimitada.
- Validación local final: followups+isolation 34/34; jsonb+post-sale+policy unit 21/21; typecheck y ESLint focalizado pasan. Logs isolation-fix-*.log en /private/tmp/studyx-piloto-4375-20261207/.
- El commit local 6e292af sólo importó fixtures de dc46195 para reproducir; NO integrarlo nuevamente. Integrar únicamente el nuevo commit fix informado al coordinador.
