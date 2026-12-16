# StudyX · Diseño general del panel de revisión

**Estado:** implementado y probado localmente. Aún no publicado. Las capturas muestran datos ficticios.

## Problema

Gabi necesita encontrar rápido la respuesta que quiere revisar y dejar su observación sin salir del chat. Thiago y Lucas necesitan ver la misma evidencia y poder distinguir una mala respuesta de un problema de entrega o de llamada.

## Solución

Una bandeja privada en `/revision` con tres zonas. A la izquierda se buscan y filtran conversaciones. En el centro se lee el historial. A la derecha se valora al bot y se toman notas, con el diagnóstico reservado a administradores.

| Acceso | Personas | Qué puede hacer |
| --- | --- | --- |
| Revisión | Gabi | Buscar y leer chats, valorar al bot y dejar notas internas |
| Administración | Thiago y Lucas | Todo lo anterior, más diagnóstico de entregas y llamadas de sólo lectura |

### Dos estados que no se mezclan

- **Valoración del bot:** Positivo, Neutral, Negativo o Sin evaluar. Es manual, compartida y atribuida. El equipo puede cambiarla o quitarla.
- **Resultado de venta:** Pendiente o Compró. Lo determina un pago real, vigente y confirmado de Stripe vinculado al chat. Un link enviado, un «ya pagué» o una conversación cerrada no cuentan como compra. Se excluyen pagos de prueba, reembolsados y de enlaces reemplazados.

Por ejemplo, **Negativo · Compró** significa que la venta cerró y que aun así hay algo que mejorar en la atención.

## Principios de experiencia

1. **Primero el chat.** El historial ocupa la zona principal. Las notas quedan al lado para que la persona no pierda el contexto.
2. **Evaluar con evidencia.** La revisión se puede vincular a un mensaje. La valoración del bot no pretende medir la venta ni interpretar automáticamente el ánimo del cliente.
3. **Mostrar lo necesario para cada rol.** El equipo comparte el mismo historial, pero los detalles técnicos no forman parte de la vista de Gabi.

## Dirección visual

Una mesa de revisión tranquila y compacta, más cerca de una bandeja de soporte que de un tablero de métricas. Fondo lavanda muy claro, conversación sobre blanco, violeta para selección y estados de revisión con texto explícito. La tipografía Geist y los estilos existentes se conservan. El contraste y la posición de los elementos distinguen mensaje entrante, respuesta del bot y nota interna.

### Pantallas y componentes

| Vista | Elementos principales |
| --- | --- |
| Ingreso privado | Correo, contraseña y mensajes de estado del acceso |
| Bandeja | Buscar por nombre o terminación del teléfono, estado del chat, pestañas Todas / Pendientes / Compró, tarjetas con valoración y venta |
| Conversación | Mensajes ordenados, fecha local, estado de entrega cuando está disponible y acción Anotar por mensaje |
| Cuaderno | Valoración actual, autor y fecha, nota general o vinculada y listado de observaciones |
| Diagnóstico admin | Actividad reciente de entregas y llamadas, con su estado y código de error si existe |

En escritorio se ven las tres zonas. En pantallas medianas el cuaderno baja debajo del chat. En móvil la lista, el chat y las notas se apilan, con acceso directo a las notas. Las acciones usan botones y enlaces navegables con teclado, foco visible y estados escritos que no dependen sólo del color. Una valoración no borra una nota que todavía se está escribiendo.

## Arquitectura e integración

El panel corre en el mismo backend Next.js de StudyX. El bot, Stripe y la pasarela de voz conservan su funcionamiento actual. El panel lee el registro que ya existe en Supabase, no pide las conversaciones en vivo a Botpress ni a Retell.

| Capa | Responsabilidad |
| --- | --- |
| Supabase Auth | Verifica el ingreso. El servidor cruza la identidad con la lista de personas y roles autorizados |
| Servidor de StudyX | Carga bandeja, mensajes y diagnóstico según permisos. Guarda notas y valoraciones con acciones internas |
| Proyecciones de revisión | Exponen sólo conversaciones con pertenencia verificable a StudyX. Omiten credenciales de acceso identificadas y no devuelven claves ni enlaces de pago como datos del checkout |
| Registros privados | Guardan notas y valoraciones, con autor y fecha. No modifican el historial, no alimentan al bot y no crean pagos ni llamadas |

El estado **Compró** sale del registro de pagos verificados del chat. El diagnóstico de voz muestra el estado disponible en StudyX, sin traer grabaciones ni transcripciones externas.

## Contrato REST propuesto

**No está implementado ni es necesario para usar la pantalla actual.** Se agregaría sólo si otro frontend o servicio necesita consumir la revisión de StudyX.

| Método y ruta | Resultado |
| --- | --- |
| `GET /api/revision/conversaciones` | Lista paginada con búsqueda y filtros |
| `GET /api/revision/conversaciones/{id}` | Cabecera, historial y notas, con paginación independiente |
| `POST /api/revision/conversaciones/{id}/notas` | Crea una nota de texto con un ID de mensaje opcional |
| `PUT /api/revision/conversaciones/{id}/valoracion` | Establece Positivo, Neutral o Negativo, o quita la valoración |
| `GET /api/revision/conversaciones/{id}/diagnostico` | Devuelve actividad técnica, sólo para admins |

El servidor deriva el autor de la sesión y comprueba que la conversación pertenezca a StudyX. No acepta un rol, autor o estado de venta declarado por el cliente.

## Alcance y habilitación

Fuera de alcance: enviar mensajes al cliente, iniciar llamadas, editar conversaciones, cambiar el bot, exportar conversaciones o habilitar el panel sin cuenta.

Para publicarlo faltan el entorno acordado, las cuentas autorizadas, las migraciones del panel y una prueba con cada rol. No hace falta cambiar Xendra ni Retell para activar esta versión.
