import crypto from "node:crypto";
import fs from "node:fs";
const target =
  process.argv.slice(2).find((arg) => !arg.startsWith("--")) ?? ".env";
if (fs.existsSync(target)) {
  console.error(`${target} ya existe; no se sobrescribió.`);
  process.exit(1);
}
const prod = process.argv.includes("--production");
let text = fs.readFileSync(
  new URL("../../.env.example", import.meta.url),
  "utf8",
);
for (const key of [
  "JWT_ACCESS_SECRET",
  "JWT_PLAYBACK_SECRET",
  "REGISTRATION_INVITE_CODE",
])
  text = text.replace(
    new RegExp(`^${key}=.*$`, "m"),
    `${key}=${crypto.randomBytes(32).toString("hex")}`,
  );
if (prod) {
  text = text.replace("NODE_ENV=development", "NODE_ENV=production");
  for (const [key, value] of Object.entries({
    DATABASE_PATH: "/srv/alpinefilm/database/alpinefilm.sqlite",
    VIDEO_DIR: "/srv/alpinefilm/videos",
    POSTER_DIR: "/srv/alpinefilm/posters",
    SUBTITLE_DIR: "/srv/alpinefilm/subtitles",
    UPLOAD_DIR: "/srv/alpinefilm/uploads",
  }))
    text = text.replace(new RegExp(`^${key}=.*$`, "m"), `${key}=${value}`);
}
fs.writeFileSync(target, text, { mode: 0o600, flag: "wx" });
console.log(`Configuración creada en ${target}; secretos no mostrados.`);
