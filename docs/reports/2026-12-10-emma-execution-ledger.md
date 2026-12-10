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

Revisión inicial aprobada. Integrados A (`b7d53e3`, `a41e233`, `23a5f04`), B (`ec8d77e`) y C (`5155e39`, `a698774`), junto con migración `cdda95a`. El commit `f184377` agrega las pruebas combinadas y la versión técnica v225; el canónico v132 y ambos generados siguen idénticos a la base.

- Línea base válida: cluster nativo nuevo en 55433, 1433 integraciones aprobadas, dos fallos heredados en `course-bonus-followup`, 21 omitidas. La misma suite de bonificaciones aislada en una copia limpia pasa 27/27: los conteos globales capturan un fixture ajeno pendiente.
- Combinadas: cinco aprobadas en dos archivos, incluyendo tres conversaciones/recuperaciones y dos escenarios con procesos OS independientes (llamada única y seguimiento único con replay). La fixture positiva abre ventana antes del cierre. Deben repetirse al integrar las últimas correcciones B.
- Tipos raíz/Botpress y lint aprobados en los puntos verificados. ADK check: `valid=true`, sin errores ni advertencias de validación; el flush de telemetría del CLI fue bloqueado por la red.
- Build base: materiales 114/114; Turbopack bloqueado por EPERM de proceso/bind PostCSS incluso con escalación. Arquitecto aprobó alternativa webpack, que compiló y generó las rutas correctamente. Repetir en fuente definitiva y distinguir ambos resultados.
- La prueba conjunta encontró que exigir consentimiento `allowed` también para preguntar descartaba el estado normal `unknown`; A lo corrigió manteniendo bloqueo/revocación/política y todos los requisitos de ejecución. Se confirmó después el diálogo completo con un único despacho simulado.
- Primera auditoría integrada: C aprobado con prueba de recuperación postcommit tras lease vencido; A pidió y recibió procedencia separada de rechazo/candidato/agotamiento. B está cerrando disposición durable para evitar starvation por más de 50 borradores omitidos, frescura ante cita nueva y captura WhatsApp previa a ingesta. Las reproducciones de backlog y raw capture fallaron antes del arreglo. El arquitecto pidió precisión de timestamps Meta y huella de cita independiente de zona de sesión.

## Cierre local verificado

Integrado el addendum B como `6f209db16d3ff78d3526ba688f727a7445596bf3`, con disposición durable de revisión, agenda vigente, captura Meta sin ingesta/precisión temporal y conciliación de aceptación posterior al bloqueo. Fuente de aplicación definitiva: ese SHA. Pin verificado: `a5a524139cfa68463079792fb8cc15f93344f17f`, brain v225/canónico v132. Ningún cambio de código después del pin.

- Global final: **6106 unitarias y 1488 integraciones aprobadas, cero fallidas**. Unitarias: 27 omitidas y 7 todo. Integración: 29 omitidas, de las cuales ocho se ejecutaron separadamente por HTTP real y aprobaron 8/8; las otras 21 son preexistentes. Las cinco combinadas y dos escenarios OS están incluidos en la corrida global. Los dos fallos de bonificaciones de la línea base no reaparecieron; no se cambiaron sus assertions.
- Tipos raíz/Botpress, lint y ADK aprobados. Webpack final aprobado con materiales 114/114. Turbopack final mantiene el bloqueo ambiental EPERM previamente revisado.
- Preparación local desde worktree limpio del pin: `prepared=true`, fuente `6f209db…`, hash de instrumentación `4fac64dd9b9e167f50a6d9b84015656441f01d4d1aded48977148e677568ab76`, sin build remoto ni operaciones remotas.
- Dictamen final del arquitecto: sin hallazgos materiales abiertos, aprobado para publicar sólo la rama de revisión; **no apto ni autorizado para desplegar**. Gates: modelo real autorizado, bundler de publicación y migración de lease previa. Permanecen revisión manual de borradores y causas históricas pendientes de Sigma.

Informe de entrega y resumen saneado: `docs/reports/2026-12-10-emma-llamadas-continuidad.md` y `docs/reports/evidence/2026-12-10-emma-continuidad/verification-summary.json`. La confirmación del SHA remoto de la única rama autorizada se comunica al cerrar la publicación. No desplegar ni mezclar a main.
