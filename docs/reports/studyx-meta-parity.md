# StudyX Meta — evidencia local de paridad

Ejecución del plan 2026-12-06, etapas 0–7. Sin push, despliegue, mensajes, llamadas, cobros, altas o escrituras compartidas.

## Referencia

- Base piloto: `24181349be505f9b99c8e8251879623cb437f2ca` (incluye `4df52b0`). Main verificado por fetch: `550d92d524794879da69ddcabb7b330e8142c70e`. Remoto piloto: `ce5fe5a`.
- Rama local: `codex/meta-direct-studyx`.
- Brain v218, canónico v126. Generados ambos SHA256 `063271820eaeec36a49d0ede11de8a8ec6ef152bfe4bd8b145ec6d6b3c6801c4`; canónico Markdown `a3364bc688dc1cfbe02a490e282662c0192cb53b275f7bbb796a2fba87a88911`; brain `2f38612dbe46d567c5c50722900785ee57e9730f482146824ac8f432e4cfd074`.
- Baseline: `npm run test:unit -- tests/unit/messaging/whatsapp-webhook.test.ts tests/unit/messaging/whatsapp-cloud-channel.test.ts`: 20/20, 408 ms.
- Revisión inicial architect: 8/10. Se exigen propiedad/revisión atómicas, idempotencia de efecto independiente del proveedor, ventana por chat empresarial, motor real sin stub, recuperación después de commit y propiedad de avisos.
- Alojamiento propuesto: consumidor acotado, despertar con Next after y recuperación autenticada independiente. Presupuesto, frecuencia y alojamiento efectivos de Sigma PENDIENTES; no se agrega horario por suposición.

## Etapas

En ejecución. Los resultados reales y pendientes se completan por paquete. Golden DeepSeek real PENDIENTE: el plan excluye créditos y rondas masivas en esta ejecución.
