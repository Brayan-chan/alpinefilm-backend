#!/bin/sh
# Read-only diagnostics; deliberately does not print .env or credentials.
set -u
cat /etc/alpine-release
uname -m
node --version
rc-service alpinefilm status
ss -lntp 'sport = :3000'
tailscale serve status
cd /opt/alpinefilm/backend || exit 1
node --input-type=module -e 'import {config} from "./dist/src/config.js"; console.log({HOST:config.HOST,PORT:config.PORT,DATABASE_PATH:config.databasePath,VIDEO_DIR:config.videoDir,UPLOAD_DIR:config.uploadDir});'
ls -ld /srv/alpinefilm /srv/alpinefilm/database /srv/alpinefilm/videos /srv/alpinefilm/uploads
ls -l /var/log/alpinefilm.log /var/log/alpinefilm.err
df -h /srv/alpinefilm
free -h
curl --fail --max-time 5 http://127.0.0.1:3000/api/v1/health
