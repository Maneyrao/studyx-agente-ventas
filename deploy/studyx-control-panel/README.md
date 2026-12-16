# Paquete de publicación de `studyx-control-panel`

El panel se publica como una app Next.js mínima, no como el repo entero (ver
docs/runbooks/conversation-review.md). Esta carpeta tiene todo menos el código
del panel, que se copia desde el repo al publicar.

1. Aplicar antes las migraciones `studyx_review` pendientes en la base de StudyX.
   El panel nuevo falla al cargar si faltan.
2. Armar el paquete en un directorio temporal:
   ```bash
   D=$(mktemp -d) && cp -R deploy/studyx-control-panel/. "$D"
   cp -R src/app/revision "$D/src/app/revision"
   mkdir -p "$D/src/lib" && cp -R src/lib/conversation-review "$D/src/lib/conversation-review"
   cd "$D" && npm ci && npx next build
   ```
3. `vercel link --yes --project studyx-control-panel`, borrar el `.env.local` que
   crea el link y `vercel deploy --prod`.

`verify-panel-connection.mjs` sólo corre si `STUDYX_REVIEW_LIVE_ENABLED=1` está
definida en el entorno de build de Vercel. Hoy no lo está, así que no frena un
deploy hecho sin migraciones.
