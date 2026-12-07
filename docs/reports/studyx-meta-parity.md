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

## Verificaciones por paquete

| Etapa | Estado local | Evidencia | Limitación |
|---|---|---|---|
| 0 | APROBADO | Fetch y referencia; baseline unit 20/20, ingreso Postgres 5/5, typecheck | No verifica artefacto remoto |
| 1 datos | APROBADO | Commit `14372dc`; rutas/continuidad 14/14; revisión architect corregida | BSUID nuevo retenido; permisos de transporte se completan en consumidores |
| 2 | APROBADO en su alcance | Recuperación 7/7; wakeup/webhook/drain 15/15; persistencia webhook 5/5; ESLint | Composición del motor etapa 4; alojamiento aún pendiente |
| Cercos de efectos | APROBADO local | `whatsapp-turn-ownership` + `commit-before-outbound`: 6/6 | Revisión de integración final pendiente |
| Importación real | APROBADO local | Node + loader TS sin alias; hook prohíbe runtime: RED `BOTPRESS_RUNTIME_FORBIDDEN` → GREEN | Build completo pendiente |

La revisión de etapa 2 encontró y corrigió dos P1 con RED→GREEN: la cola de estados comparte ahora orden y lease sólo con estados; una entrada de Botpress sin número resuelve vinculaciones verificadas de la integración y retiene ambigüedad. Revisión acotada posterior: ambos resueltos, sin hallazgos nuevos.

La dependencia de esquema declarada es la misma Zui 2.4.1 que resuelve el SDK real de Botpress; no se cambian esquemas, brain ni prompt. El stub exclusivo de tests utiliza esa biblioteca real para representar los tipos del runtime. Los handlers nuevos usan `@vercel/functions` 3.12.1 para contadores y duración sin datos personales; no se consultó ni activó Observability remoto. Zod del backend conserva 4.4.3.

La prueba de procedencia H2 detectó el cambio de workflow durante la extracción (16/17 en la selección con importación portable). Es un bloqueo esperado del pin anterior: se re-fijará al candidato de código congelado antes de la verificación final, conservando brain v218/canónico v126. No se debilita el guard ni se publica el artefacto.
