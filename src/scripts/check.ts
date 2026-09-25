import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { config } from "../config.js";
import { db } from "../db.js";
for (const dir of [
  config.videoDir,
  config.posterDir,
  config.subtitleDir,
  config.uploadDir,
])
  fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);
if (fs.statSync(config.videoDir).dev !== fs.statSync(config.uploadDir).dev)
  throw new Error(
    "VIDEO_DIR y UPLOAD_DIR deben estar en el mismo sistema de archivos para finalizar con rename",
  );
execFileSync(config.FFMPEG_PATH, ["-version"], { stdio: "ignore" });
execFileSync(config.FFPROBE_PATH, ["-version"], { stdio: "ignore" });
db.prepare("SELECT 1").get();
db.close();
console.log("Configuración, SQLite, permisos y ffprobe: OK");
