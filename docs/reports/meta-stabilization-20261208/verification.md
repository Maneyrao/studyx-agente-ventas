# Verificación de entrega

Candidato verificado: `82dd5839b7e0e333accde94d85fb75e32eb04373`. Código fijado en `600240d332c0d810ffffd282aac525b2a5c3161d`; los commits posteriores sólo completan procedencia y documentación. Base remota reconsultada: `7e8ae7d9e5370d6da5478a62379ef5255b2ce35d`. Brain **219**, prompt **130**.

## Resultado y alcance

| Comprobación | Resultado |
|---|---|
| TypeScript del repositorio, `tsc --noEmit` | Aprobado |
| Motor portátil, `tsc --noEmit -p botpress-agent` | Aprobado con SDK declarado 2.0.8 y heap predeterminado |
| ESLint completo, `eslint . --max-warnings=0` | Aprobado, sin advertencias |
| Unitarias y contratos seleccionados, 76 archivos | 1.307 aprobadas |
| Integraciones seleccionadas, 44 archivos | 591 casos aprobados tras correcciones enfocadas; 1 smoke Gemini real omitido por ausencia de clave |
| Preview separado, 6 archivos | 20 aprobados |
| Build de producción, `npm run build` | Aprobado desde caché vacía con `tsconfig.whatsapp-direct.json`, prebuild de materiales y dependencias físicas de raíz |
| Migraciones desde cero | Roles + 141 migraciones + seed: 143 archivos aplicados; siete nuevas también sobre esquema anterior |
| Reversión de código sobre las siete migraciones | Código 7e8, dos archivos de regresión existentes: 21/21 aprobados |

Se hizo una corrida integrada y se repitieron sólo comprobaciones afectadas por defectos concretos. La corrida inicial tuvo 588 integraciones aprobadas, tres fallos y un smoke omitido. Después del ajuste de typing y de la expectativa de recibo, los tres archivos afectados pasaron **36/36**. El preview pasó **20/20** tras instalar su esquema local exclusivo; typing/gates pasó **21/21** y la procedencia final **16/16**. Estos conteos se solapan: no se suman a los casos únicos de la tabla ni se presentan como otra corrida completa.

La compilación inicial detectó un fixture incompleto y lint encontró dos variables desestructuradas sin uso; ambos se corrigieron. La comprobación portátil inicial resolvía un SDK global 2.0.5 y agotó memoria: se verificó con el SDK 2.0.8 declarado, sin aumentar heap. Ese enlace temporal se retiró antes de construir el backend. El build limpio utiliza el layout de Sigma con dependencias instaladas en la raíz; ambos checks se acreditan bajo sus dependencias correspondientes. Los fallos iniciales de build se debían a enlaces locales hacia otro checkout y a ese enlace temporal fuera del root de Turbopack; no se modificó la configuración de la aplicación para ocultarlos.

Las listas exactas están en [unit-files.txt](evidence/unit-files.txt), [integration-files.txt](evidence/integration-files.txt) y [preview-files.txt](evidence/preview-files.txt). [Resultado final y hashes de logs](evidence/verification-final.json), [corrida inicial conservada](evidence/verification-initial.json), [ensayo de migraciones](evidence/migration-rehearsal.json), [migración 07](evidence/migration-rehearsal-07.json) y [rollback final](evidence/migration-rehearsal-07-rollback.json). Los logs extensos y conexiones privadas permanecen fuera de Git.

## Reproducción segura

Utilizar PostgreSQL 17 descartable en un puerto loopback admitido por `tests/helpers/db.ts`. Preparar roles, migraciones ordenadas y seed con `ON_ERROR_STOP=1`; nunca ejecutar ese bootstrap sobre Sigma. Crear bases separadas para unitarias con DB, integración y preview. Sólo la base denominada `studyx_whatsapp_preview` recibe además los tres archivos existentes `scripts/sql/meta-test-queue.sql`, `meta-test-delivery.sql` y `meta-test-catalog.sql`.

Ejecutar en un entorno vacío de credenciales externas con `DATABASE_URL` y `TEST_DATABASE_URL` apuntando a esa base local, `TZ=UTC`, `NEXT_TELEMETRY_DISABLED=1`, y el preload `scripts/lib/whatsapp-pilot-local-preload.cjs` mediante `NODE_OPTIONS=--require=<ruta correctamente entrecomillada>`. No cargar `.env` de producción. El preload bloquea sockets externos. Desde la raíz:

```sh
node node_modules/typescript/bin/tsc --noEmit
node node_modules/eslint/bin/eslint.js . --max-warnings=0
xargs node node_modules/vitest/vitest.mjs run --config vitest.config.mts < docs/reports/meta-stabilization-20261208/evidence/unit-files.txt
xargs node node_modules/vitest/vitest.mjs run --config vitest.integration.config.mts < docs/reports/meta-stabilization-20261208/evidence/integration-files.txt
# Cambiar explícitamente las dos URLs a la base preview antes del siguiente comando.
xargs node node_modules/vitest/vitest.mjs run --config vitest.integration.config.mts < docs/reports/meta-stabilization-20261208/evidence/preview-files.txt
npm run build
```

Para comprobar todo el proyecto portátil se necesitan sus dependencias declaradas: ejecutar su typecheck por separado. Un enlace que salga del directorio raíz no debe permanecer durante el build de Turbopack. Las dependencias y caches locales no forman parte de la rama.

## Evidencia de comportamiento y límites

Los recorridos usan handlers/cron/trabajadores reales con servicios externos interceptados. Se cubren recibos tardíos/anticipados, consentimiento natural y oki, negativa pendiente fuera de orden, deduplicación, medios y caption, opt-out, agotados y reapertura acoplada, entrega parcial, aceptación temprana y cambio de plan, pago/alta/postventa, agenda y seguimiento, atribución/CRM/memoria, contactos simultáneos y caídas de proceso.

Architect revisó el diseño inicial y el candidato integrado. Sus hallazgos de orden durable, progreso de recuperación, permisos diferidos e interruptor global fueron corregidos y reproducidos; el ajuste final de typing también fue revisado. La evidencia local prueba mecánica, persistencia, permisos y compatibilidad de los recorridos examinados. **No prueba naturalidad real, entrega física en un teléfono, permisos/saldo de proveedores ni funcionamiento en producción.** Esas verificaciones corresponden a Lucas según el [handoff](handoff.md).
