# Entrega consolidada de Emma — 15 diciembre 2026

Candidata de integración para Lucas, con Zelle apagado. StudyX no fue actualizado en producción; no se aplicaron migraciones ni se escribieron datos en bases remotas, ni se ejecutaron llamadas, mensajes, correos, cobros o altas reales. El rollout requiere una pausa coordinada de procesamiento Botpress que conserve capturas; versiones mixtas no son compatibles. El estado final y la evidencia están en [verificación](verificacion.md); el alcance pendiente no equivale a aceptación live.

Comprobaciones posteriores al pedido de despliegue: [preflight, tooling actualizado y bloqueos reales](preflight-despliegue.md). StudyX sigue con la versión anterior; el preflight completo no está aprobado.

## Cambios integrados

- Se recuperaron las seis ramas y las modificaciones sin commit. Las ramas/worktrees originales permanecen; una única rama concentra la entrega: `claude/consolidacion-emma-auditoria`.
- Llamadas: nombre de pila como único dato personal solicitado en A/B/voz/Sheets, conservando teléfono verificado, PSTN, disponibilidad, consentimiento, destino alternativo explícito e idempotencia.
- Pagos: correo escrito en WhatsApp con prueba de ingesta y reconfirmación de correcciones. Reserva, revisión y reenvío usan nombre/correo canónicos; el caché no puede cambiar el snapshot. Un checkout pendiente externo con identidad anterior se rechaza para conciliación.
- Alumno con incidencia: hold persistente y auditable, bloqueo de efectos comerciales/seguimientos, cierre validado; acceso y obligaciones ya pagadas siguen operando. Emma conserva la redacción comercial; backend valida hechos y autorizaciones.
- Recuperación: reparación financiera transaccional y relectura concurrente, lookup Xendra honesto, liberación auditada de cuarentenas, barrido Sheets con rotación/backoff y protección de casts de claves antiguas inválidas y readiness de columnas/índices/cuerpos de funciones.
- PostgreSQL: cuarentena del piloto acotada al backlog accionable, revocación de leases denegados, índices concurrentes y preparación repetible. No se confunde benchmark local con rendimiento en producción.
- Zelle completo bajo flag desactivado: USD 360 único y bonificados, evidencia sin alta, verificación manual autorizada, referencia bancaria única, transacción atómica y avisos durables sin reenvíos inciertos automáticos. Stripe conserva sus tres planes.
- Simulación: offline por defecto, presupuesto explícito para sintéticos certificados, juez externo deshabilitado y protección contra export de conversaciones reales hacia modelos. No se ejecutaron llamadas de modelo reales.

## Entregables

| Pedido | Archivo |
|---|---|
| 1. Resumen ejecutivo | Este documento |
| 2. Tabla de 57 hallazgos | [hallazgos-57.md](hallazgos-57.md) |
| 3. v123/v133/consolidada | [emma-14-y-personalidad.md](emma-14-y-personalidad.md) |
| 4. Las 14 incidencias | [emma-14-y-personalidad.md](emma-14-y-personalidad.md) |
| 5. Pruebas y regresiones | [verificacion.md](verificacion.md) y [resultados.json](resultados.json) |
| 6. Migraciones/orden | [Runbook](../../runbooks/consolidacion-emma-2026-12-15.md) y [manifest/checksums](migraciones.json) |
| 7. Variables sin secretos | [Runbook](../../runbooks/consolidacion-emma-2026-12-15.md) |
| 8. Dependencias externas | [Runbook](../../runbooks/consolidacion-emma-2026-12-15.md) |
| 9. Despliegue/reversión | [Runbook](../../runbooks/consolidacion-emma-2026-12-15.md) |
| 10. Rama/SHA | [Mensaje de entrega](mensaje-lucas.md) |
| 11. Mensaje para Lucas | [mensaje-lucas.md](mensaje-lucas.md), preparado, no enviado |

## Límites de aceptación

Las 32 conversaciones reales no se exportaron: no se proporcionó una conexión dedicada de lectura autorizada para esta ejecución. La comparación sintética determinista detecta guardas, no certifica naturalidad ni equivalencia del modelo. La comparación de personalidad conserva la referencia v123/brain 215 y las decisiones posteriores autorizadas; queda aceptación conversacional real con datos anonimizados y presupuesto aprobado.

Antes de dinero live requieren decisión explícita los pendientes financieros de paquete 3 (múltiples sesiones por referencia y refunds/disputas), además de Stripe/Central/configuración externa. Lanes y segunda línea siguen bloqueados por sus hallazgos independientes. La matriz distingue estos pendientes del código integrado; no se ocultan bajo el resultado de las pruebas.


## Conservación del trabajo previo

Se integraron los HEAD finales de datos 3e84ea0, retención 58e4c69, regresiones 55c9258, Zelle d1d60a4 y sim 72ddd0a. Los fixes posteriores de identidad/voz, privacidad del simulador y pruebas quedaron en la rama consolidada, con commits por bloque. No se reescribió historia ni se borraron worktrees.

Datos, regresiones, Zelle y sim quedaron limpios. Retención conserva dos cambios locales heredados de puertos del harness (`scripts/pg-native-up.sh`, `tests/helpers/db.ts`); permanecen en su worktree y patch de recuperación. La entrega usa el harness normalizado y con guardas de preservación. El proyecto principal y las conexiones existentes no se tocaron. Los clústeres de corridas fallidas/interrumpidas se preservaron por rename; no hubo limpieza selectiva para hacer pasar la suite.


[Revisión final del architect](revision-architect.md): aprobada la entrega Git, con límites operativos explícitos.
