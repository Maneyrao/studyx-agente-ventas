# Piloto 7602 · planes de pago (17-dic-2026)

## Incidente
`workspaces.metadata.payment_options` del Supabase del piloto (ref `ewahsiuyrzsyatqaemer`) se cargó con
importes numéricos (`30`, `360`) desde el preparador local `activacion-1712/catalog.cjs` (líneas 33-34).
`readStudyxPaymentOptions` (`src/features/orchestration/domain/business-context.ts`) exige cadenas decimales
exactas (`'30.00'`, `'360.00'`) y descarta el conjunto entero → `catalog.payment_plans` vacío → Emma pedía
elegir «uno de los tres planes» sin poder mostrarlos. La validación compartida NO se relajó.

## Corrección de datos (aplicada 17-dic-2026 ~14:33Z)
`scripts/piloto-7602/normalize-payment-options.ts`. Simula por defecto; `--apply` escribe en una transacción
con `FOR UPDATE` y comparación exacta del valor previo. Sólo cambia `installment_amount` y `total_amount`
(misma cantidad, representación en cadena). Aborta si un código, cuota, moneda, importe (sin redondeo) o
enlace no es el esperado, si los enlaces no son `test_` y distintos, o si no coinciden por código con
`PAYMENT_LINK_SANDBOX_*` (`PILOT7602_EXPECTED_LINKS`). Comprueba con el lector real antes de confirmar.

Huellas: antes `9aad6db8fc6320ea` → después `feb62bfcd0fcf89b`. Respaldo fuera del repo:
`~/.local/share/studyx/piloto-7602/paridad-1712/respaldos/payment-options-1797517992398.json`.

## Reversión
```
PILOT7602_OWNER_DATABASE_URL=… PILOT7602_DB_CA=…/supabase.crt \
npx tsx scripts/piloto-7602/normalize-payment-options.ts --restore <respaldo.json> --backup-dir <dir>
```
Sólo restaura si el valor vigente es exactamente el que escribió el script (si no, `RESTORE_CONFLICT`).

## Futuras cargas
El preparador local `catalog.cjs` ya genera cadenas (`'30.00'`, `'60.00'`, `'360.00'`); copia previa en
`catalog.cjs.antes-paridad-1712`. No volver a copiar el catálogo de producción para esto: basta este script.
