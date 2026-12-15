# Retención por soporte abierto

Un alumno con problema abierto conserva la respuesta de Emma, la verificación de pago, el alta y la entrega de acceso. Se suspenden efectos comerciales: links (incluida prueba de USD 0,50), bonos, llamadas de venta, silencio, seguimiento comercial y check-in de precio. No se envía una notificación humana ni se promete contacto/plazo.

El cerebro v228 propone `support_issue` con `status`, `source_message_id`, `source_quote` literal y categoría opcional. El commit contrasta esa evidencia con los mensajes entrantes reales del lote y con pago verificado/alta o declaración del cliente. Un fallo de tarjeta/link antes de comprar no abre retención. Se conserva una única fila abierta por contacto entre conversaciones; repetir una apertura mantiene su fecha original. Una propuesta rechazada revierte también la apertura; el motor conserva la declaración citada durante la reparación y el backend vuelve a validarla antes de persistirla.

La resolución del cliente necesita una declaración de solución citada en un mensaje entrante posterior a la apertura. “Gracias”, una negación de solución o un mensaje anterior no cierran el caso. El turno que cierra permanece sin efectos comerciales. Las filas resueltas se conservan con su evidencia; no se borran para reabrir ventas.

## Cierre manual auditable

Aplicar sólo tras confirmar que asistencia resolvió el problema, mediante acceso operativo autorizado al workspace. No hay cron de cierre automático. El siguiente SQL se ejecuta en una transacción, con parámetros del operador (UUID del caso y workspace, identidad nominal y motivo/ticket); nunca sustituir identidad por un valor genérico ni incluir credenciales del alumno.

```sql
BEGIN;
UPDATE public.contact_support_holds
SET status='resolved', resolved_at=clock_timestamp(), resolved_by='operator',
    resolved_operator_id=:'operator_id', resolved_operator_reason=:'reason'
WHERE id=:'hold_id'::uuid AND workspace_id=:'workspace_id'::uuid AND status='open'
  AND length(trim(:'operator_id'))>0 AND length(trim(:'reason'))>0
RETURNING id, workspace_id, contact_id, status, resolved_at,
          resolved_operator_id, resolved_operator_reason;
COMMIT;
```

Esperar exactamente una fila. Cero filas significa caso equivocado, otro workspace o cierre ya realizado; investigar, no crear otra fila resuelta. La aplicación expone el mismo contrato en `resolveSupportHoldV1` y exige identidad y motivo para `operator`, o turno/mensaje/cita posterior para `customer`.

## Migración y operaciones

Apertura y reservas toman el candado del contacto dentro de la transacción, antes de conversación, venta y oferta/pago. Esto impide que una reserva concurrente continúe con una lectura anterior a la apertura. La prueba de interleaving observa el bloqueo real en `pg_stat_activity`, confirma la apertura y exige el rechazo de la reserva.

Aplicar `20261216070001_contact_support_holds.sql` antes de habilitar el nuevo código. Es aditiva, sin backfill ni cierre de casos existentes. RLS impide acceso de `anon` y `authenticated`; sólo roles operativos tienen permisos. La función `studyx_private.ops_obligations` conserva los contadores anteriores y añade `support_hold_stale`: retenciones abiertas hace más de tres días. El monitor operativo debe mostrar/alertar ese contador; la alerta por sí sola no resuelve el caso ni notifica al alumno.

No requiere variable nueva. Lucas debe aplicar migración, publicar contratos/cerebro juntos y comprobar el monitor de obligaciones. Mantener llamadas futuras y proactividad v133 deshabilitadas según la configuración vigente. No ejecutar esta guía contra producción sin autorización operativa separada.
