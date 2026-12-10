# Emma: registro de ejecución del plan

Base solicitada: `457624f2256074db20ce483ef10b7525e3060252`, rama `codex/personalidad-martes`.
Referencias de GitHub actualizadas: `origin/main=46a9ea898c029066d4406b111e1a2be69f71bed5`, ancestro común y directo de la base. No hay evolución adicional que mezclar al iniciar.
Integración: `codex/emma-llamadas-continuidad`, worktree independiente. Los tres documentos originales del usuario permanecen sin modificar y fuera de los commits nuevos.

## Contrato aprobado por el arquitecto

- Emma interpreta, decide comercialmente y redacta. El backend valida hechos, requisitos, consentimiento, propiedad y unicidad de los efectos.
- A conserva sólo interpretación estructurada del mismo turno vigente. No hereda autorización. Negativa posterior, supersesión o pérdida de propiedad invalidan el trabajo anterior.
- B controla seguimiento saliente, conserva `post-call:<call_id>` y distingue análisis recibido, resultado informado y efecto verificado. Revalida pago, inbound, baja, nueva llamada y ruta en la frontera física.
- C controla entrada y liquidación de lotes. No libera indiscriminadamente, no acorta esperas ni crea otra cola. Instrumenta el punto donde se decide retener.
- El líder controla contratos compartidos, migraciones, versiones, fuente canónica y procedencia. La voz v132 basada en v123 se conserva salvo necesidad demostrada.
- Cierre con revisión arquitectónica, pruebas por bloque y combinadas, tipos, lint, build y procedencia. Una simulación no acredita personalidad con modelo real ni explica por sí sola incidentes históricos.

## Entorno y línea base

PostgreSQL 17.10 descartable, ligado únicamente a `127.0.0.1:55432`, creado mediante `scripts/setup-meta-test-db.mjs`, migraciones y seed completos. Bases independientes `studyx_pilot_emma`, `studyx_pilot_emma_a`, `_b`, `_c`. Proveedores simulados; ninguna llamada, envío, pago o alta real.

- Unitarias iniciales: 6052 aprobadas, 1 fallo ambiental por socket IPC de tsx denegado en sandbox, 27 omitidas y 7 pendientes. La prueba IPC pasó fuera del sandbox.
- Tipos y lint iniciales: aprobados.
- Primer intento de integración usó por error el rol de aplicación para cargar fixtures privados. Es un error de preparación, no evidencia de defectos del producto. Se repite con administrador de la base descartable; las pruebas de permisos usan `SET LOCAL ROLE orchestrator_role`.

## Decisiones de integración

- La función nueva `whatsapp_inbox_lease_owned` permite comprobar la reserva vigente sin conceder lectura de la cola privada al rol de aplicación. Es sólo lectura, limitada por captura, token y alcance exactos; no concede permiso comercial ni modifica trabajos. Pruebas de C verificarán vencimiento, token ajeno y permisos.
- Las causas históricas de la demora posllamada y de `OWNER_OR_SCOPE_HELD` permanecen abiertas mientras no haya reproducción discriminante o registros de Sigma. La observabilidad se entrega como observabilidad.

## Estado

Revisión inicial aprobada. Bloques A, B y C en ejecución paralela desde el mismo SHA. Resultados y auditoría final se documentarán en el informe de entrega.
