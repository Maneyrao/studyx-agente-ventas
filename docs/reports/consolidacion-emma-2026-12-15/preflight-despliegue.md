# Diagnóstico posterior al pedido de despliegue

La candidata sigue pendiente de publicación operativa. El backend público respondió HTTP 200, `status=ok`, con commit `f9d618382f21ac0e1086da4f8b8988d781bd86cd` el 15 de diciembre de 2026 a las 20:04:47 UTC. Las mejoras de la candidata todavía no están activas allí. No se realizaron llamadas, mensajes, correos, cobros ni altas reales; Zelle continúa apagado.

## Evidencia adicional

- Se construyó el bundle ADK instrumentado de la base runtime `2d792ca40af6a7672e1731605ad7a5276e8ba4d9`, brain 229/canónico 135. SHA256: `ce645af85cf01731bd5ab21074e1495718e7e317a4df88ee8b77702fbb2c6c0f`, 25.096.014 bytes. Esta construcción es posterior a la entrega inicial, que sólo había preparado fuentes.
- La identidad remota de Botpress pasó la comprobación live. Su origen de backend coincide con el servicio público anterior. La API no expuso código remoto verificable: no se atribuye un número de brain a ese bot.
- El primer preflight sin `--publish` rechazó la modificación de `studyxPostSale`. El tooling `0a1de2b500807abf27773620d5ad79cc5ff9aa58`, revisado por el architect, permite exclusivamente la transición exacta observada que agrega `dispatch_token` UUID opcional. Conserva los demás contratos y permite combinar ese parche con el evento comercial ya revisado.
- La corrección pasó 86/86 pruebas focales de contratos, ADK, destino y procedencia, TypeScript raíz y ESLint. El runtime, prompt y pin de instrumentación permanecen iguales; se reutiliza su evidencia integral anterior, sin presentar esas suites como ejecutadas nuevamente.
- El segundo preflight, con el publisher actualizado, pasó identidad y el contrato de eventos. **El preflight completo sigue fallido:** se detuvo en `INTEGRATION_CHANGED:whatsapp.disabledChannels`. El remoto conserva `["channel"]`; la definición generada omite el campo y el publicador compara contra `[]`. Es una diferencia de miembros, no de orden ni de representación vacía. No se amplió la guarda, no se modificó la conexión y no existe recibo de publicación.

Hashes del tooling utilizado:

| Archivo | SHA256 |
|---|---|
| `scripts/lib/botpress-additive-event-contract.mjs` | `51071aeca21ece9a290fcdb7e0f8d95028562ad9b56a4f117918b6f5f67d8346` |
| `scripts/publish-botpress-code-preserving-connections.mjs` | `b8a1affb6641f174e5eb086f94050ed222910ab8c0d86a8e4adee2038d4e5580` |

## Requisitos para continuar

1. Resolver la procedencia de `disabledChannels` preservando las conexiones actuales. No convertir el gate en una excepción genérica ni sincronizar la configuración remota para hacerlo pasar.
2. Acreditar el proyecto/deployment que controla el alias productivo. El proyecto enlazado del equipo personal existe, pero el conector y el fallback CLI no permitieron atribuirle el alias público utilizado por Botpress. No crear un proyecto sustituto.
3. Confirmar el alcance de autorización de migraciones remotas y obtener el inventario de la base efectiva del deployment. El manifiesto contiene 19 migraciones candidatas; no equivale a 19 pendientes demostradas en producción. La conexión cacheada del checkout principal se inspeccionó en transacción READ ONLY confirmada: 16 de 43 checks presentes y 27 faltantes, sin versiones de diciembre en ledger. Su correspondencia con la base productiva actual no está acreditada. No se aplicaron migraciones ni se escribieron datos en bases remotas.
4. Acordar una pausa durable que conserve captura entrante y detenga todos los consumidores. No existe esa barrera verificada en el repositorio. `automationEnabled=false` retorna antes de la ingesta y no cubre followup/postventa; desactivar DIRECT, vaciar scope o cambiar owner a paused tampoco satisface el requisito. No iniciar un rollout con contratos mixtos.
5. Confirmar con Xendra/Retell el contrato mínimo de llamada y su idempotencia/callbacks. Las pruebas con proveedores simulados no certifican aceptación real.

## Uso del tooling actualizado

La preparación archiva la base runtime fijada. El helper corregido pertenece al checkout de control posterior; ejecutar el publisher por ruta absoluta desde la copia mutable de `botpress-agent`. Invocar el script archivado en la base antigua volvería a utilizar la guarda anterior. Registrar separadamente SHA del checkout de control, hashes del tooling, base runtime, instrumentación y bundle.

El diagnóstico sin `--publish` autentica y consulta Botpress/registry, actualiza snapshots locales y construye el bundle; no actualiza el bot. Usar `DO_NOT_TRACK=1`, evidencia nueva con directorio 0700 y archivos 0600. Los snapshots privados pueden contener configuración sensible: no publicarlos ni imprimir logs completos.

## Incidente del CLI y contención

Durante el diagnóstico, `vercel env run ... -- node <script.mjs>` fue interpretado por el CLI nativo 65.3.1 como publicación de un archivo. Creó un proyecto de diagnóstico separado, que fue eliminado inmediatamente tras verificar su identidad. La API confirmó la retirada del proyecto, deployment y alias; el servicio StudyX conservó su versión anterior. El enlace local accidental quedó preservado con otro nombre para impedir su reutilización.

La revisión estática del CLI indica subida del archivo seleccionado, sin recorrer checkout/imports/archivos env vecinos ni copiar automáticamente todo el entorno heredado al deployment. El script generado contenía consultas de metadatos y referencias a variables, sin credenciales literales ni datos de clientes. El inventario, los logs y el entorno efectivo históricos del proveedor ya no pudieron recuperarse después de la retirada: no se presenta esto como una auditoría forense remota completa. La evidencia mínima, hashes y resúmenes redactados quedaron en el registro local `auditoria-studyx/consolidacion-15dic/despliegue-diagnostico-20261215`. No repetir ese comando.

El architect aprobó el tooling y la entrega Git. Los bloqueos anteriores siguen impidiendo el rollout.
