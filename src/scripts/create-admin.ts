import crypto from "node:crypto";
import { z } from "zod";
import { db } from "../db.js";
import { hashPassword } from "../security.js";
const [username, password, displayName = username] = process.argv.slice(2);
const p = z
  .object({
    username: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9_.-]{3,40}$/),
    password: z.string().min(8).max(200),
    displayName: z.string().trim().min(1).max(100),
  })
  .safeParse({ username, password, displayName });
if (!p.success) {
  console.error(
    'Uso: npm run admin:create -- usuario contraseña "Nombre" (contraseña de 8+ caracteres)',
  );
  process.exit(1);
}
if (
  db
    .prepare("SELECT id FROM users WHERE username=? COLLATE NOCASE")
    .get(p.data.username)
) {
  console.error("Ese usuario ya existe.");
  process.exit(1);
}
db.prepare("INSERT INTO users VALUES(?,?,?,?,?,?,?)").run(
  crypto.randomUUID(),
  p.data.username,
  p.data.displayName,
  await hashPassword(p.data.password),
  "admin",
  1,
  new Date().toISOString(),
);
db.close();
console.log(`Administrador ${p.data.username} creado.`);
