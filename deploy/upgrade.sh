#!/bin/sh
# Run from the extracted candidate under /opt/alpinefilm/update.* as root.
# Existing code (including .git, local patches and dependencies) is retained.
set -eu
[ "$(id -u)" -eq 0 ] || { echo 'Ejecuta como root'; exit 1; }
current=/opt/alpinefilm/backend
candidate=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
case "$candidate" in /opt/alpinefilm/update.*) ;; *) echo 'Extrae el paquete en /opt/alpinefilm/update.XXXXXX'; exit 1;; esac
[ -f "$current/.env" ] || { echo 'Falta el .env actual; no se modificó el servidor.'; exit 1; }
node -e 'if(Number(process.versions.node.split(".")[0])<24)process.exit(1)' || { echo 'Se requiere Node 24+'; exit 1; }
command -v ffmpeg >/dev/null || { echo "Instala ffmpeg: apk add ffmpeg"; exit 1; }
command -v ffprobe >/dev/null || { echo 'Falta ffprobe'; exit 1; }
command -v curl >/dev/null || { echo 'Falta curl'; exit 1; }
cd "$candidate"
# Reuse the actual server configuration, never the Mac development .env.
cp -p "$current/.env" .env
chmod 600 .env
npm ci --include=dev
npm run build
npm test
# Importing config does not connect to or migrate the database.
node --input-type=module -e '
import fs from "node:fs";
import {config} from "./dist/src/config.js";
if(!fs.existsSync(config.databasePath)) throw new Error("No existe la base configurada; revisar rutas antes de actualizar");
if(!config.DATABASE_PATH.startsWith("/") || !config.VIDEO_DIR.startsWith("/") || !config.POSTER_DIR.startsWith("/") || !config.SUBTITLE_DIR.startsWith("/") || !config.UPLOAD_DIR.startsWith("/")) throw new Error("Esta actualización requiere rutas de datos absolutas fuera del código");
for(const dir of [config.databasePath,config.videoDir,config.posterDir,config.subtitleDir,config.uploadDir]) if(dir.startsWith("/opt/alpinefilm/")) throw new Error("Los datos deben permanecer fuera del directorio que se reemplazará");
if(fs.statSync(config.videoDir).dev!==fs.statSync(config.uploadDir).dev) throw new Error("Videos y uploads deben compartir sistema de archivos");
console.log("Configuración válida. HOST="+config.HOST+" PORT="+config.PORT+" REGISTRATION_ENABLED="+config.REGISTRATION_ENABLED);
'
# Everything above runs while the existing service is still available.
backup_dir=$(mktemp -d /opt/alpinefilm/backup.XXXXXX)
chmod 700 "$backup_dir"
cp -p /etc/init.d/alpinefilm "$backup_dir/alpinefilm.initd"
printf '%s\n' "$backup_dir" > /opt/alpinefilm/last-upgrade-backup
chmod 600 /opt/alpinefilm/last-upgrade-backup
swapped=0
stopped=0
finished=0
on_exit() {
  code=$?
  trap - EXIT
  if [ "$finished" -eq 0 ] && [ "$stopped" -eq 1 ]; then
    if [ "$swapped" -eq 0 ]; then
      rc-service alpinefilm start || true
    else
      rc-service alpinefilm stop || true
      echo "Actualización incompleta. Conserva $backup_dir; contiene código, .env y SQLite previos."
      echo 'No repitas la actualización ni restaures SQLite a ciegas. Comparte el error (sin secretos).'
    fi
  fi
  exit "$code"
}
trap on_exit EXIT
rc-service alpinefilm stop
stopped=1
# Snapshot SQLite without importing the new migration module.
node --input-type=module - "$backup_dir" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync,backup} from 'node:sqlite';
import {config} from './dist/src/config.js';
const directory=process.argv[2];
const db=new DatabaseSync(config.databasePath,{readOnly:true});
await backup(db,path.join(directory,'database.sqlite'));
db.close();fs.chmodSync(path.join(directory,'database.sqlite'),0o600);
fs.writeFileSync(path.join(directory,'database-path.txt'),config.databasePath+'\n',{mode:0o600});
JS
# The old tree is preserved in full, including untracked server patches.
mv "$current" "$backup_dir/backend"
if ! mv "$candidate" "$current"; then
  mv "$backup_dir/backend" "$current"
  exit 1
fi
swapped=1
cd "$current"
# Correct existing service accounts whose primary group may be nogroup.
grep -q '^alpinefilm:' /etc/group || addgroup -S alpinefilm
id alpinefilm >/dev/null 2>&1 || adduser -S -D -H -G alpinefilm -s /sbin/nologin alpinefilm
if ! id -Gn alpinefilm | tr ' ' '\n' | grep -qx alpinefilm; then addgroup alpinefilm alpinefilm; fi
chown root:alpinefilm .env
chmod 640 .env
chmod 755 "$current"
for log in /var/log/alpinefilm.log /var/log/alpinefilm.err; do touch "$log"; chown alpinefilm:alpinefilm "$log"; chmod 640 "$log"; done
cp deploy/alpinefilm.initd /etc/init.d/alpinefilm
chmod 755 /etc/init.d/alpinefilm
# Run migrations and permission checks as the service user.
su alpinefilm -s /bin/sh -c 'cd /opt/alpinefilm/backend && node dist/src/scripts/check.js'
rc-update add alpinefilm default
rc-service alpinefilm start
health_url=$(node --input-type=module -e 'import {config} from "./dist/src/config.js";const host=config.HOST==="0.0.0.0"?"127.0.0.1":config.HOST;process.stdout.write(`http://${host}:${config.PORT}/api/v1/health`);')
attempt=0
until curl --fail --silent --show-error --max-time 5 "$health_url"; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 10 ] || exit 1
  sleep 2
done
printf '\n'
sleep 3
rc-service alpinefilm status
finished=1
echo "Actualización terminada. Respaldo protegido: $backup_dir"
echo 'Debes iniciar sesión otra vez en la app. El .env y las rutas de datos del servidor se conservaron.'
