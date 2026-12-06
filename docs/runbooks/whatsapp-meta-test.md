# Conversar con Emma desde el número de prueba de Meta

El número comercial sigue en Botpress. Para esta prueba se usa el número de Meta que ya tiene el equipo. El servicio crea un chat local cuando un participante habilitado le escribe por primera vez. Permite probar dos o más turnos, la memoria inmediata, el catálogo local y la recepción de los estados de entrega. El modelo para texto es DeepSeek.

## Preparar la prueba

1. Usá el checkout de `chau-botpress` con sus dependencias instaladas, PostgreSQL 17 y pgvector. Ejecutá `npm run whatsapp:meta-test:db` en la raíz. Crea y prepara un Postgres local privado en el puerto 55583. Es seguro volver a ejecutarlo. El catálogo proviene del seed del repositorio. No copia chats, pagos ni alumnos de producción.
2. Copiá `.env.meta-test.example` a `.env.meta-test.local`. Completá el ID de la cuenta de WhatsApp Business (WABA), el ID del número de prueba, el secreto de su aplicación, el token de acceso de Meta, la versión de Graph configurada y una clave de desarrollo de DeepSeek. Elegí un token privado para verificar el webhook. En `STUDYX_META_TEST_RECIPIENTS`, poné los teléfonos de quienes prueban, con prefijo internacional, separados por comas. Deben estar habilitados para el número de prueba en Meta. La URL de base puede quedar en blanco. No pegues secretos en Git ni en el chat.
3. Ejecutá `npm run whatsapp:meta-test -- --check`. Verifica la base, el catálogo y que el número configurado pertenece a esa WABA. Rechaza el número comercial conocido. Esta comprobación sólo lee de Meta. Para las salidas el token también necesita permiso de mensajería.
4. Ejecutá `npm run whatsapp:meta-test` y dejá el proceso activo. El servicio escucha en `127.0.0.1:8788`. Usá un túnel HTTPS hacia ese puerto o un dominio de prueba que ya tenga ese encaminamiento. La única ruta pública del proceso es `/api/webhooks/whatsapp`.
5. En la **aplicación de prueba** de Meta, configurá la URL HTTPS con esa ruta y el mismo token de verificación. Confirmá que la app está suscrita a la WABA de prueba y al campo `messages`. Si la app o la suscripción también sirve al número comercial, dejá su configuración intacta y prepará un destino aislado para el número de prueba antes de continuar.
6. Desde un teléfono habilitado escribí «Hola» al número de prueba y continuá con «me interesa fotografía». Confirmá en el teléfono que llegó una respuesta por turno, que reconoce el tema y que una reentrega del evento no duplica la respuesta. Conservá como evidencia el estado de entrega o lectura. La aceptación de la API por sí sola no demuestra la entrega al teléfono.

## Alcance y cierre

La dirección de respuesta se toma del remitente verificado por Meta. Se conserva el historial en la base de prueba. El receptor valida la firma y el número de destino. Durante la generación se solicita a Meta el indicador de escritura. Si falla, Emma sigue con la respuesta. Entre burbujas de un mismo turno hay una pausa de 1,5 segundos. El envío vuelve a comprobar destinatario, ventana, consentimiento y autorización del turno. Un rechazo explícito por límite de frecuencia admite hasta tres solicitudes en total. Ante un timeout con aceptación incierta no se reenvía automáticamente.

La prueba cubre conversación de texto. No habilita enlaces de cobro, altas, llamadas, bonificaciones, envío de programas o imágenes, audios, seguimientos ni plantillas fuera de ventana. Los contactos sin teléfono verificable quedan pendientes. La prueba comercial completa y el cambio de proveedor del número real son pasos posteriores.

Para detener el servicio, usá Ctrl+C y cerrá el túnel. Podés detener también la base con `npm run whatsapp:meta-test:db -- --stop`. El historial local se conserva para la próxima sesión. El archivo de credenciales y los datos de la base están excluidos de Git.
