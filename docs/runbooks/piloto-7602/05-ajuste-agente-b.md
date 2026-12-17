# Ajuste sugerido al agente B (opcional, no requerido por el backend)

Caso: 17-12-2026, llamada del 7602 al 4497. Al detectar un contestador, la herramienta
`registrar_resultado` informó `resultado: no_contactar` sin `pidio_no_contactar`.

El backend ya no depende de este ajuste: una etiqueta `no_contactar` enviada durante la
llamada sin `pidio_no_contactar: true` queda como reclamo pendiente hasta el análisis final
(webhook `call_analyzed` o la recuperación de Retell), y nunca revoca por sí sola.

Para el prompt o la descripción de la herramienta en Retell:

- Contestador, casilla o sistema automático: `resultado: buzon_de_voz`.
- `no_contactar` sólo cuando la persona pide que no la contacten, siempre con
  `pidio_no_contactar: true`. Así la baja se aplica en el acto, sin esperar el webhook.
- En el análisis final (`custom_analysis_data`), `pidio_no_contactar` debe ser `true` o
  `false` de forma explícita. Si falta, una etiqueta temprana queda sin resolver: el
  seguimiento se retiene y se cierra sin envío a los 15 minutos.
