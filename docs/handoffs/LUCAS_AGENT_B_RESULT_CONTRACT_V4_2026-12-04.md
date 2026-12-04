# StudyX ↔ Xendra — `registrar_resultado` v4

StudyX conserva el contrato v3 y agrega una revisión opcional del acuerdo de voz.

## Campo nuevo

```json
{
  "revision": 1
}
```

- Es un entero entre 1 y 100.
- La primera versión enviada por B usa `1`.
- Un reintento debe repetir exactamente la misma revisión y el mismo contenido.
- Si el cliente corrige el acuerdo durante la llamada, B incrementa la revisión y envía el estado completo corregido.
- Nunca reutilizar el mismo número para contenido distinto.

## Selección y resultado

- `curso_seleccionado` lleva únicamente el código canónico de un curso elegido o confirmado.
- `plan_code` se envía únicamente cuando el plan fue elegido o confirmado.
- Mencionar, comparar u ofrecer un curso no cambia la selección.
- StudyX guarda selección y resultado en una sola operación. Si una parte falla, no queda un resultado parcial.
- Una revisión atrasada no reemplaza otra con un número mayor.

## Acciones que requieren confirmación de herramienta

- Usar `link_enviado_sin_pago` sólo si `enviar_link_pago` respondió `ok: true` y `pago.enviado: true`.
- Usar `seguimiento_agendado` sólo si `agendar_seguimiento` respondió `ok: true` y `seguimiento.agendado: true`.
- Usar `venta_confirmada` sólo con pago verificado por el backend.
- Si la herramienta no confirma la acción, conservarla en `compromiso_pendiente`; no declararla ejecutada.

## Ejemplo de corrección válida

Primera versión:

```json
{
  "revision": 1,
  "resultado": "no_interesado",
  "resumen": "La persona evaluó Fotografía Profesional.",
  "curso_seleccionado": "fotografia_profesional"
}
```

Corrección confirmada durante la misma llamada:

```json
{
  "revision": 2,
  "resultado": "link_enviado_sin_pago",
  "resumen": "La persona cambió a Plomería y recibió el link.",
  "curso_seleccionado": "plomeria",
  "plan_code": "monthly_12"
}
```

La segunda versión sólo es válida si `enviar_link_pago` confirmó el envío. Si falló, el resultado debe describir el estado real y `compromiso_pendiente` puede indicar que el link quedó pendiente.
