# B — última compatibilidad de postventa
- Aislado reprodujo exactamente3fallos legacy: pago paid con source válida y provider Botpress, sin otros registros de origen comercial/ingreso/call. La guarda genérica negaba; paymentId helper marcaba pago/job y devolvía lease_lost1 antes de Central.
- SQL confirmó source_matches=true, payment_status=paid, job_status=leased, attempt_count=1 y marcas PILOT_SCOPE_DENIED; no era orden de suite ni fallo del proveedor.
- Excepción aprobada por architect sólo en isPilotPaymentEffectAllowed: la obligación financiera existente puede probar su fuente mediante conversación/contacto exactos, workspace activo, membresía activa, sin contradicción de binding/SI a otro workspace y sin huella Meta.
- Generichelper, nuevas reservas Agent A/B, autorizaciones financieras, linaje, estados y reglas de alta/postventa quedan intactos. Ninguna marca se elimina.
- Tests existentes post-sale16/16 pasan sin editar fixtures/asserts. Aislamiento17/17 incluye positivo genericfalse/financialtrue y negativos payment desconocido, contacto/workspace cruzados, source de otro contacto, binding en otro workspace, Meta y marca previa.
- Validación final33/33, typecheck/ESLint/diffcheckPASS; logs isolation-postsale-*.log en /private/tmp/studyx-piloto-4375-20261207/.
