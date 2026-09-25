#!/bin/sh
set -eu
[ "$(id -u)" -eq 0 ] || { echo "Ejecuta como root"; exit 1; }
cd /opt/alpinefilm/backend
node -e 'if(Number(process.versions.node.split(".")[0])<24)process.exit(1)' || { echo "Se requiere Node 24 o superior"; exit 1; }
command -v ffmpeg >/dev/null || { echo "Instala ffmpeg: apk add ffmpeg"; exit 1; }
command -v ffprobe >/dev/null || { echo "Instala ffmpeg (incluye ffprobe)"; exit 1; }
grep -q "^alpinefilm:" /etc/group || addgroup -S alpinefilm
id alpinefilm >/dev/null 2>&1 || adduser -S -D -H -G alpinefilm -s /sbin/nologin alpinefilm
# Existing accounts may have nogroup as their primary group.
if ! id -Gn alpinefilm | tr ' ' '\n' | grep -qx alpinefilm; then addgroup alpinefilm alpinefilm; fi
for dir in videos posters subtitles uploads database backups; do install -d -o alpinefilm -g alpinefilm -m 750 "/srv/alpinefilm/$dir"; done
chown alpinefilm:alpinefilm /srv/alpinefilm
chmod 750 /srv/alpinefilm
npm ci
npm run build
if [ ! -f .env ]; then npm run env:setup -- .env --production; fi
chown root:alpinefilm .env
chmod 640 .env
# Code stays owned by root; only media/data directories are writable by the service.
for log in /var/log/alpinefilm.log /var/log/alpinefilm.err; do touch "$log"; chown alpinefilm:alpinefilm "$log"; chmod 640 "$log"; done
cp deploy/alpinefilm.initd /etc/init.d/alpinefilm
chmod 755 /etc/init.d/alpinefilm
rc-update add alpinefilm default
# Validate configuration and migrate using the service account, not root.
su alpinefilm -s /bin/sh -c 'cd /opt/alpinefilm/backend && node dist/src/scripts/check.js'
echo "Instalado. Revisa .env, crea el administrador como alpinefilm e inicia el servicio."
