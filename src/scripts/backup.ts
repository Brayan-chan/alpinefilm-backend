import fs from "node:fs";
import path from "node:path";
import { backup } from "node:sqlite";
import { db } from "../db.js";
const destination = process.argv[2];
if (!destination) {
  console.error("Uso: npm run backup -- /ruta/respaldo.sqlite");
  process.exit(1);
}
const target = path.resolve(destination);
if (fs.existsSync(target))
  throw new Error("El respaldo ya existe; no se sobrescribió.");
await backup(db, target);
fs.chmodSync(target, 0o600);
db.close();
console.log(
  "Respaldo SQLite creado. Los archivos multimedia se respaldan por separado.",
);
