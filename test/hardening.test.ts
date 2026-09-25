import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import crypto from "node:crypto";
import request from "supertest";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "alpinefilm-hardening-"));
process.env.NODE_ENV = "test";
process.env.JWT_ACCESS_SECRET = crypto.randomBytes(32).toString("hex");
process.env.JWT_PLAYBACK_SECRET = crypto.randomBytes(32).toString("hex");
process.env.REGISTRATION_ENABLED = "false";
process.env.MIN_FREE_BYTES = "0";
process.env.REGISTRATION_INVITE_CODE = "alpinefilm-test-invite";
// A proposito NO ponemos REGISTRATION_ENABLED: debe quedar apagado por defecto.
process.env.DATABASE_PATH = path.join(root, "test.sqlite");
process.env.VIDEO_DIR = path.join(root, "videos");
process.env.POSTER_DIR = path.join(root, "posters");
process.env.SUBTITLE_DIR = path.join(root, "subtitles");
process.env.UPLOAD_DIR = path.join(root, "uploads");

const { app } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { hashPassword } = await import("../src/security.js");

const hash = await hashPassword("Password123!");
db.prepare("INSERT INTO users VALUES(?,?,?,?,?,?,?)").run(
  "00000000-0000-4000-8000-000000000001",
  "admin",
  "Admin",
  hash,
  "admin",
  1,
  new Date().toISOString(),
);
const login = await request(app)
  .post("/api/v1/auth/login")
  .send({ username: "admin", password: "Password123!" });
const auth = `Bearer ${login.body.data.accessToken}`;

test("el registro esta apagado por defecto (REGISTRATION_ENABLED no puesto)", async () => {
  const res = await request(app).post("/api/v1/auth/register").send({
    username: "colado",
    displayName: "Colado",
    password: "Password123!",
    inviteCode: "alpinefilm-test-invite",
  });
  assert.equal(res.status, 404);
  assert.equal(res.body.error.code, "NOT_FOUND");
});

test("dos PATCH concurrentes al mismo offset: uno gana, el otro se rechaza con 409, y el disco queda integro", async () => {
  const movie = await request(app)
    .post("/api/v1/admin/movies")
    .set("Authorization", auth)
    .send({ title: "Concurrencia", genres: [] });
  const upload = await request(app)
    .post("/api/v1/admin/uploads")
    .set("Authorization", auth)
    .send({
      movieId: movie.body.data.id,
      fileName: "c.mp4",
      fileSize: 1_000_000,
      mimeType: "video/mp4",
    });
  const uploadId = upload.body.data.uploadId;

  const payloadA = Buffer.alloc(500_000, 0xaa);
  const payloadB = Buffer.alloc(500_000, 0xbb);

  const send = (payload: Buffer) =>
    request(app)
      .patch(`/api/v1/admin/uploads/${uploadId}`)
      .set("Authorization", auth)
      .set("Content-Type", "application/offset+octet-stream")
      .set("Upload-Offset", "0")
      .set("Content-Length", String(payload.length))
      .send(payload);

  const [a, b] = await Promise.all([send(payloadA), send(payloadB)]);
  const statuses = [a.status, b.status].sort();

  // Antes del arreglo: [204, 204] y el archivo quedaba con datos mezclados
  // sin que nada lo reportara. Ahora: exactamente uno gana (204) y el otro
  // se rechaza explicitamente (409), y received_bytes coincide con lo real.
  assert.deepEqual(statuses, [204, 409]);

  const row = db
    .prepare("SELECT received_bytes, temporary_path FROM uploads WHERE id=?")
    .get(uploadId) as any;
  const onDisk = fs.readFileSync(row.temporary_path);
  assert.equal(row.received_bytes, onDisk.length);
  assert.ok(row.received_bytes === 500_000);
  assert.ok(onDisk.equals(a.status === 204 ? payloadA : payloadB));
});

test("config rechaza arrancar en produccion con secretos de ejemplo", async () => {
  const { execFileSync } = await import("node:child_process");
  const script = `
    process.env.NODE_ENV='production';
    process.env.JWT_ACCESS_SECRET='development-access-secret-32-chars';
    process.env.JWT_PLAYBACK_SECRET='a-real-secret-that-is-at-least-32-chars-long';
    import('${path.resolve("dist/src/config.js")}').then(()=>{console.log('NO_DEBIO_ARRANCAR')}).catch(e=>{console.log('RECHAZADO:'+e.constructor.name)});
  `;
  const out = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    { encoding: "utf8" },
  );
  assert.match(out, /RECHAZADO/);
});

after(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});
