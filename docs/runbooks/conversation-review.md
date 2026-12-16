# Panel de revisión de conversaciones de StudyX

El panel vive en `/revision` y no altera el comportamiento de los agentes. El rol
`reviewer` lee conversaciones y etiquetas, y agrega notas internas. El rol `admin`
también puede cambiar las valoraciones y ver el diagnóstico de entregas y llamadas.
Thiago y Lucas pueden tener una cuenta admin cada uno. Gabi usa revisión.

## Habilitación

1. Aplicar sólo las migraciones de revisión en el entorno autorizado, con
   espera de locks corta. Crean un esquema privado y un rol sin inicio de sesión.
   Las tablas de notas y valoraciones no instalan índices ni claves foráneas
   en las tablas del bot. El único trigger sobre ellas es la señal de mensajes
   nuevos (ver «Mensajes en vivo»). Las políticas validan los vínculos al escribir
   y las vistas dejan fuera a los chats eliminados o archivados.
2. Provisionar un usuario **dedicado** de PostgreSQL con inicio de sesión y
   herencia de `studyx_review_role`. No darle `orchestrator_role`, privilegios
   de administrador, ni acceso a tablas base. Configurar un límite de sentencia
   de 5 segundos. Usar el DSN de ese usuario en `STUDYX_REVIEW_DATABASE_URL`
   con TLS en el entorno publicado. El panel no reutiliza `DATABASE_URL`.
3. En el proyecto Supabase Auth del entorno, crear las cuentas de correo
   confirmadas y acordar una entrega segura de sus contraseñas. Si se usa el alta
   normal de Supabase, cada titular debe confirmar su correo antes de ingresar.
   No hay ruta de registro en el panel. Configurar `STUDYX_REVIEW_SUPABASE_URL` y
   `STUDYX_REVIEW_SUPABASE_PUBLISHABLE_KEY` (no una clave administrativa).
4. Configurar `STUDYX_REVIEW_MEMBERS` con el UUID de Auth de cada cuenta y
   rol. Ejemplo con un UUID ficticio:

   ```json
   {"10000000-0000-4000-8000-000000000001":{"name":"Gabi","role":"reviewer"}}
   ```

   La identidad y el rol se comprueban en servidor. Una cuenta técnicamente
   válida que no aparece en la lista no entra. Quitar un UUID en la
   configuración efectiva revoca el acceso al panel. Las sesiones del panel
   duran como máximo 8 horas en total: el token de acceso dura una hora y se
   renueva con un token de refresco (cookie httpOnly) mientras la pestaña está
   abierta. La renovación vuelve a comprobar la lista y el correo confirmado.
5. Publicar sólo la pantalla de revisión y sus dependencias en
   `studyx-control-panel`. No publicar el repositorio entero ni su configuración
   de tareas del bot. El paquete separado exige un entorno Preview o Production
   y `STUDYX_REVIEW_LIVE_ENABLED=1`. Probar con ambas cuentas cuando estén
   confirmadas.
6. Mantener la protección estándar de Vercel en Preview. El dominio de
   producción `studyx-control-panel.vercel.app` permite abrir el formulario sin
   cuenta de Vercel, pero exige una sesión del panel para acceder a conversaciones,
   notas y eventos. Su regla WAF se limita a POST bajo `/revision` en ese dominio.

## Mensajes en vivo

- Aplicar sólo las migraciones `private_review_message_broadcast` y
  `review_signal_off_hot_path` (esta última la aplica Lucas) y habilitar
  `STUDYX_REVIEW_EVENTS_ENABLED=1` en el paquete de revisión. Hay un único
  trigger sobre `public.messages`: a nivel de sentencia (`AFTER INSERT ... FOR
  EACH STATEMENT`), sin consultas a tablas ni vistas (sólo lee las filas de la propia
  sentencia para descartar llamadas manuales), que emite una señal
  vacía por cada sentencia de inserción. No contiene contenido, datos de
  contacto ni identificadores del chat, y un error de la señal nunca rechaza el
  mensaje. El panel comprueba en servidor qué es visible al volver a leer y no
  consulta por reloj.
- Al habilitar o quitar una cuenta, mantener en sync `STUDYX_REVIEW_MEMBERS`
  y `studyx_review_events.members`. El canal sólo admite las cuentas de esa
  lista. El acceso al contenido se vuelve a comprobar en el servidor.
- El panel vuelve a leer al recibir la señal o al reconectarse. Si hay un
  borrador, conserva tanto la nota como la actualización pendiente. Si se cae
  la conexión, se puede usar **Actualizar**. Cambios sin mensajes nuevos, como
  una valoración de otro revisor, no disparan esta señal.
   Confirmar que un visitante sin sesión no recibe mensajes y que
   `?diagnostico=1` no expone datos técnicos a revisión. Confirmar que las
   notas aparecen sólo en este panel y no generan salidas del bot.

## Cobertura y límites

- La fuente es la base de StudyX. Incluye conversaciones abiertas y cerradas
  cuya pertenencia al workspace activo pueda verificarse por sus vínculos
  canónicos. Chats sin vínculo verificable, con vínculos contradictorios o
  de contactos eliminados quedan fuera. No se trae historial no guardado del
  proveedor, ni audio o transcripciones externas de Retell.
- La lectura del chat no muestra credenciales de campus identificadas. La
  búsqueda opera sobre nombres y las últimas cuatro cifras del teléfono,
  no sobre contenido sensible. La proyección no incluye metadata cruda.
- Las notas se agregan al chat o a un mensaje. Conservan autor y hora del
  servidor, no se editan en este MVP y no forman parte de la memoria del bot.
- La valoración del bot es manual e interna: Positivo, Neutral y Negativo.
  Es independiente de la venta. Antes de evaluar, o al quitar la valoración,
  el chat figura como Sin evaluar. Cada cambio conserva su autor y fecha.
- Compró exige un pago de Stripe real, vigente y confirmado, vinculado
  al mismo chat, contacto y workspace. No cuentan pagos de prueba (incluido
  el cobro de verificación de USD 0,50), devueltos o de un link reemplazado,
  ni pagos de otros chats ni mensajes que afirman que se pagó.
  Pendiente significa que este chat no tiene una compra
  confirmada bajo ese criterio, aunque la conversación esté cerrada.
- No hay envío de mensajes, disparo de llamadas, reinicio de memoria ni
  cambios del bot desde el panel.
