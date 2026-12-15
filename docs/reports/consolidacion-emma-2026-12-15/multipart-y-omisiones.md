# Omisiones y contrato multipart

En la configuración inicial se omitían 58 casos:17 de Sheets,9 de HTTP posllamada,20 de preview Meta y12 con proveedores/modelos reales. Se recuperaron los 46 casos locales. En las corridas finales, Sheets 17 y HTTP 9 están incluidos en sus globales correspondientes; preview 20/20 conserva su harness dedicado.

La unitaria final omite 11 evaluaciones reales DeepSeek y mantiene 7 TODO sin cuerpos ejecutables. La integración final omite 21 casos:20 preview ya aprobados aparte y 1 smoke Gemini real. Los 12 externos no se ejecutaron. Los TODO no son resultados verdes ni se cuentan como pruebas ejecutadas.

## Evidencia adicional ejecutada

| Grupo | Resultado | Condición de harness |
|---|---:|---|
| Sheets idempotency |17/17| TEST_DATABASE_URL local; FakeSheetsProvider. Archivo ubicado en unit pero necesita PostgreSQL. |
| Posllamada HTTP |9/9| TEST_DATABASE_URL y POST_CALL_HTTP_DATABASE_URL a la misma base local; rol orchestrator_role por startup option, Next y compositores/proveedores simulados. |
| Meta preview |20/20| DB local dedicada studyx_whatsapp_preview, copia preservada; scripts/sql/meta-test-queue.sql y meta-test-delivery.sql sólo en esa DB. HTTP loopback y Graph/model simulados. Primera corrida detectó tablas auxiliares ausentes; segunda corrida completa verde. |
| DeepSeek real |No ejecutado,11| Opt-in STUDYX_RUN_CALL_OFFER_EVAL; fuera de presupuesto/alcance autorizado. |
| Gemini real |No ejecutado,1| Smoke externo; sin credencial en el proceso de verificación. |

## Los7 TODO históricos

La entrega multipart existe desde `20260906170927_outbound_message_parts.sql`. La justificación antigua de falta de esquema ya no describe el código actual. Se conserva el registro histórico y se corrige su encabezado; los TODO no se activaron con cuerpos vacíos.

| Garantía histórica | Evidencia vigente | Límite |
|---|---|---|
| Tres textos authored→tres entregas | agent-turn-direct-bonus-commit, agent-turn-v2, process-inbound-turn-hot-path y physical-outbound-texts | Hay3partes persistidas y2entregadas en pruebas separadas; falta el recorrido literal de 3 textos en un único caso. |
| Mensaje simple conserva comportamiento | delivery-attempt-fencing y course-program-delivery | Contenido, identidad e idempotencia probados; «igual a antes» no certifica todo N-1. |
| Link autorizado en una parte | agent-turn-v2 y physical-outbound-texts | Assertion links/actions/jobs=1; no implica3burbujas para el pago. |
| Diez replays dejan3partes | Replay de2partes en agent-turn-v2; unicidad de esquema | Falta el caso literal 10×3 con mismos IDs/índices. |
| Reintentar sólo parte fallida | course-program-delivery conserva PDF aceptado y reintenta imagen; hot-path exige lease nueva | Falta circuito de 3 textos, nueva lease sólo para el texto fallido y posterior éxito. |
| Descartar parte inválida y continuar | agent-turn-partial-veto-transition y egress del hot-path | Contrato divergente: actualmente se rechaza el reply inválido o se pausa transporte. No autorizar descarte parcial para hacer verde el TODO. |
| Un efecto por turno | course-program-delivery, agent-turn-direct-bonus-commit y agent-turn-v2 | Cubierto para documentos/oferta/link; no usarlo como prueba universal de cualquier efecto. |

Esto constituye deuda de evidencia/contrato. No se agregó comportamiento de entrega nuevo ni se debilitó el rechazo de afirmaciones falsas.
