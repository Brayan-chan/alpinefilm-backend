# AlpineFilm Backend

API privada para Alpine Linux, Node.js 24+, Express 5 y SQLite. Archivos en disco, subidas resumibles y reproducción HTTP Range. Sin transcodificación.

## Desarrollo

```sh
npm ci
npm run env:setup
npm run check
npm run admin:create -- brayan 'CONTRASEÑA_PROPIA' 'Brayan'
npm run dev
```

`env:setup` crea `.env` con secretos aleatorios y permisos privados. No sobrescribe configuraciones existentes. Instala ffmpeg para disponer de ffprobe. Se admiten videos MP4 sin restringir sus códecs. Se comprueba que contienen video y una duración válida antes de publicarse. La reproducción directa depende de los decodificadores del dispositivo; el servidor no transcodifica.

`FRONTEND_PATH=../alpinefilm npm test` añade la prueba del cliente móvil real contra la API.

`npm test` requiere ffmpeg y abre puertos locales de prueba. `npm run build` genera `dist/src/server.js`. `npm start` ejecuta esa ruta.

## Instalación / actualización en Alpine

El código debe estar en `/opt/alpinefilm/backend`. Instala Node 24+, npm, ffmpeg y Tailscale usando los repositorios apropiados de tu versión de Alpine. No ejecutes otra copia manual si OpenRC ya controla el proceso.

Antes de actualizar, conserva el `.env` del servidor y respalda SQLite y archivos. No copies el `.env` de desarrollo de la Mac. El instalador preserva un `.env` existente; revisa sus rutas si todavía usa `./data`.

```sh
cd /opt/alpinefilm/backend
sh deploy/install.sh
```

El instalador crea usuario/directorios/logs, compila, prepara OpenRC y valida permisos como el usuario del servicio. No inicia ni reinicia automáticamente el proceso. Si había datos creados como root, corrige únicamente el propietario de sus directorios reales de datos antes de repetir `check`; no cambies de ruta sin migrar esos datos.

Para un servidor nuevo, genera configuración de producción con `npm run env:setup -- .env --production` si todavía no existe. El instalador también lo hace automáticamente.

Configuración de producción:

```dotenv
NODE_ENV=production
HOST=127.0.0.1
PORT=3000
DATABASE_PATH=/srv/alpinefilm/database/alpinefilm.sqlite
VIDEO_DIR=/srv/alpinefilm/videos
POSTER_DIR=/srv/alpinefilm/posters
SUBTITLE_DIR=/srv/alpinefilm/subtitles
UPLOAD_DIR=/srv/alpinefilm/uploads
TRUST_PROXY=loopback
```

Mantén los tres secretos generados; no utilices los valores de `.env.example`. `VIDEO_DIR` y `UPLOAD_DIR` deben estar en el mismo sistema de archivos. Conserva el backend detrás de Tailscale. Si usas conexión directa por IP durante pruebas, configura `HOST` con la IP Tailscale de la Lenovo; `127.0.0.1` requiere Serve para acceso remoto.

```sh
su alpinefilm -s /bin/sh -c 'cd /opt/alpinefilm/backend && npm run check'
# Solo si todavía no existe administrador:
su alpinefilm -s /bin/sh -c 'cd /opt/alpinefilm/backend && npm run admin:create -- brayan "CONTRASEÑA_PROPIA" "Brayan"'
rc-service alpinefilm start
rc-service alpinefilm status
curl --fail http://127.0.0.1:3000/api/v1/health
```

La contraseña del ejemplo debe sustituirse; evita conservarla en el historial del shell.

Para HTTPS privado: `tailscale serve --bg http://127.0.0.1:3000`, luego `tailscale serve status`. Copia el dominio HTTPS real al `.env` del frontend, añadiendo `/api/v1`. Serve continúa requiriendo pertenecer a Tailscale; no es Funnel. Referencia: https://tailscale.com/docs/reference/tailscale-cli/serve

## Contrato

JSON exitoso: `{ "data": ... }`. Listados de películas añaden `meta: {page,limit,total,totalPages}`. Errores: `{ "error": { "code", "message", "details", "requestId" } }`. Respuestas 204 no contienen JSON. Los archivos multimedia no usan este contenedor.

Todas las rutas llevan `/api/v1`:

| Métodos | Ruta | Acceso |
|---|---|---|
| GET | `/health` | Público, salud real |
| GET | `/config` | Usuario |
| GET | `/storage` | Admin |
| POST | `/auth/login`, `/auth/register` | Público con rate limit; registro requiere código |
| POST | `/auth/refresh`, `/auth/logout` | Refresh token en JSON |
| POST | `/auth/logout-all` | Usuario |
| GET | `/auth/me` | Usuario |
| PATCH | `/auth/password` | Usuario, `currentPassword`, `newPassword` |
| GET, POST | `/admin/users` | Admin |
| GET, PATCH, DELETE | `/admin/users/:id` | Admin; DELETE desactiva |
| POST | `/admin/users/:id/reset-password` | Admin, `password` |
| GET | `/movies`, `/movies/:id`, `/genres` | Usuario |
| GET | `/movies/:id/poster` | Usuario |
| GET | `/movies/:id/subtitles`, `/movies/:id/subtitles/:subtitleId` | Usuario |
| POST | `/movies/:id/playback-token` | Usuario; URL relativa y `expiresAt` |
| GET, HEAD | `/movies/:id/stream?token=...` | Token temporal de reproducción |
| POST | `/admin/movies` | Admin |
| PATCH, DELETE | `/admin/movies/:id` | Admin; DELETE elimina archivos |
| POST | `/admin/movies/:id/publish`, `/admin/movies/:id/unpublish` | Admin |
| POST | `/admin/movies/:id/poster` | Admin, multipart `poster` |
| POST | `/admin/movies/:id/subtitles` | Admin, multipart `subtitle`, `language`, `label` |
| GET, POST | `/admin/uploads` | Admin |
| GET, HEAD, PATCH, DELETE | `/admin/uploads/:id` | Admin |
| POST | `/admin/uploads/:id/complete` | Admin |
| GET | `/me/progress`, `/me/favorites` | Usuario |
| PUT, DELETE | `/movies/:id/progress` | Usuario |
| POST, DELETE | `/movies/:id/favorite` | Usuario |

Catálogo: `page`, `limit`, `search`, `genre`, `sort=recent|title|year`; admin admite `status`. Año, duración y portada pueden ser nulos. Los espectadores solo reciben películas publicadas. Las rutas relativas se resuelven contra el origen de la API, no concatenando otro `/api/v1`.

Todas las rutas de usuario requieren `Authorization: Bearer ACCESS_TOKEN`. Portadas y subtítulos también. La sesión se comprueba contra SQLite; logout, cambio de contraseña y desactivación revocan acceso y playback. La renovación devuelve la sesión completa y rota el refresh token. El primer despliegue de esta versión requiere iniciar sesión de nuevo.

## Subidas

1. Crear ficha (`title`, `description`, `year`, `genres`, `contentRating`).
2. `POST /admin/uploads`: `movieId`, `fileName`, `fileSize`, `mimeType: video/mp4`, `sha256` opcional.
3. Consultar offset con GET o HEAD.
4. PATCH con `Upload-Offset`, `Content-Length` y `Content-Type: application/offset+octet-stream`; respuesta 204 con nuevo `Upload-Offset`.
5. Completar, esperar inspección ffprobe y publicar.

Una subida activa por película. Los fragmentos y la finalización se excluyen mutuamente por película dentro del proceso; ejecuta una sola instancia del backend. Los fragmentos interrumpidos se truncan al último offset confirmado. Las subidas caducan a las 48 horas; limpieza al arranque y cada hora. Se recuperan finalizaciones interrumpidas antes de aceptar tráfico. No hay soporte de procesos múltiples escribiendo la misma biblioteca.

## Respaldo y operación

`npm run backup -- /srv/alpinefilm/backups/FECHA.sqlite` crea una copia SQLite consistente sin sobrescribir archivos existentes. Ejecútalo como `alpinefilm`. Los videos, portadas y subtítulos deben respaldarse por separado; para un respaldo conjunto consistente, detén escrituras durante la copia. Programar copias y rotación de logs queda para la configuración del servidor.

Las migraciones aditivas quedan registradas en `schema_migrations`. La actualización conserva usuarios y películas existentes, pero los videos antiguos sin duración necesitarán validación/reingesta antes de publicarse nuevamente.

## Protecciones conservadas del servidor

`REGISTRATION_ENABLED=false` es el valor por defecto: las cuentas se crean desde administración. Activarlo requiere `REGISTRATION_ENABLED=true` y un código de invitación propio de 12+ caracteres. La actualización preserva el `.env` de la Lenovo; no copia los secretos de desarrollo.

Cada fragmento se sincroniza a disco antes de confirmar el offset. Las pruebas de `test/hardening.test.ts` del servidor se conservaron y adaptaron a la configuración explícita de secretos. `REQUEST_TIMEOUT_MS=0` conserva el ajuste de conexiones lentas del servidor; permite configurar un límite en milisegundos.

## Actualización desde un paquete revisado

`deploy/upgrade.sh` se ejecuta como root desde un directorio `/opt/alpinefilm/update.XXXXXX`. Instala dependencias, compila y prueba antes de detener el servicio. Reutiliza el `.env` real, exige rutas de datos absolutas fuera del código, guarda una copia consistente de SQLite y mueve el árbol anterior completo a un respaldo protegido. Allí permanecen también `.git`, parches no versionados y dependencias anteriores. La ruta del respaldo queda en `/opt/alpinefilm/last-upgrade-backup`.

Después del intercambio aplica migraciones como `alpinefilm`, instala OpenRC y comprueba salud. Si falla después de intercambiar el código, detiene la nueva instancia y conserva el respaldo para recuperación supervisada; no restaura bases automáticamente. Los archivos multimedia siguen en sus directorios configurados. No se debe ejecutar en paralelo con otra actualización ni con otra instancia manual de Node.

Los archivos MPEG-TS con nombre .mp4 se preparan automáticamente al finalizar mediante ffmpeg -c copy. Se conserva el original hasta confirmar el MP4; se copia el video principal y todas las pistas de audio, omitiendo datos auxiliares. Solo se ejecuta una preparación a la vez, con límite de 30 minutos. Necesita espacio temporal adicional. Los MP4 reales se conservan sin cambios. Si se interrumpe el servidor, la subida puede finalizarse otra vez.


## Actualización 1.2.0: series

Incluye migraciones 2 y 3, administración de series/temporadas/capítulos,
preparación compartida MP4/MKV/MPEG-TS, cola persistente y reproducción de capítulos.
No requiere nuevas variables de entorno: conserva la configuración actual.
Para actualizar una instalación existente usa `deploy/upgrade.sh`, no `install.sh`
ni `env:setup`. El script conserva el .env y respalda SQLite antes de migrar.
El rollback requiere una base compatible; no basta restaurar el código anterior.

Las pruebas usan bases temporales. Ejecuta build antes de test (las pruebas de
migración importan dist). Con FRONTEND_PATH se verifica también el cliente móvil.
La validación física en Android/TV debe hacerse después de desplegar.
