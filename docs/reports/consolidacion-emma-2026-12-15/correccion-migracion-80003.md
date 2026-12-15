# Corrección de migración nueva de esta sesión

Architect aprobó corregir la migración80003 antes del primer push; no fue aplicada a bases remotas. No se reescribieron commits ni migraciones históricas anteriores a la sesión. La versión inicial permanece en c332f37 y en este registro. 80005 conserva ruta aditiva para clusters locales que ejecutaron la inicial.

- SHA256 inicial: 56336254cd14ec0c228be4269775f6db4ff3a1ab55f6b8198f75988b54fd3db7
- SHA256 corregida: 675a65a3db7735c8a4af14e17546cba4117a411893b7cb9eef704de56a175c09
- Motivo: preservar public_capture y revocar todos los jobs denegados pending/leased, incluidos activos y antiguos; preservar leases autorizados y completed. Evitar ventana de autorización incorrecta durante aplicación secuencial en la primera instalación.
