# B — compatibilidad por procedencia canónica
- La guarda reconoce tres procedencias independientes sin huella Meta: contexto comercial persistido exacto workspace/conversación/contacto; call_session correlacionada exacta; ingreso canónico procesado con message/event/thread exactos y workspace no ambiguo.
- Esto no declara un canal nuevo ni exige thread/WC a contratos comerciales que históricamente no lo requerían. Workspace/contacto activos y propiedad real de la conversación siempre se verifican.
- Binding de OTRO workspace es contradicción aun con membresía/contexto comercial en ambos. El JOIN no oculta esa contradicción; proveedor solo nunca concede permiso. La prueba de dos workspaces activos conserva A permitido/B denegado.
- Cualquier huella Meta relevante exige la política exacta; un contexto comercial tampoco habilita un efecto Meta denegado. Unknown sin procedencia sigue false.
- Reserva financiera raw con source NULL, incluyendo USD0.50, conserva el contrato explícito de IDs/configuración/autorizaciones existente sólo sin huella Meta. Agent A/B aportan su conversación real y no usan esa excepción.
- Se mantuvo validación factual de idempotencia/plan/URL antes del cerco operacional; precios, paquetes, consentimiento, personalidad y lógica comercial no cambiaron.
- Afectados focales:257/258 PASS en8archivos. El único fencing restante usaba fixture antiguo en B; el coordinador ya tiene corrección C c604c42/f1434d8 para esa expectativa de texto. No se modificó runtime de dedup/redacción.
- Pruebas de aislamiento con nuevos negativos/positivo canónico y checks focalizados: ver isolation-canonical-origin-negative/typecheck/lint.log. No se repitió fullsuite; root hará gate con fixtures C vigentes.
