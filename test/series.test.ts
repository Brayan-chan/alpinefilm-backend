import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test, { after } from "node:test";
import request from "supertest";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "alpinefilm-series-api-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_PATH: path.join(root, "db.sqlite"),
  VIDEO_DIR: path.join(root, "videos"),
  POSTER_DIR: path.join(root, "posters"),
  UPLOAD_DIR: path.join(root, "uploads"),
  SUBTITLE_DIR: path.join(root, "subtitles"),
  JWT_ACCESS_SECRET: crypto.randomBytes(32).toString("hex"),
  JWT_PLAYBACK_SECRET: crypto.randomBytes(32).toString("hex"),
  MIN_FREE_BYTES: "0",
});
const { app } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { hashPassword } = await import("../src/security.js");
const { cleanSeriesFiles } = await import("../src/series.js");
const stamp = new Date().toISOString();
for (const role of ["admin", "viewer"])
  db.prepare("INSERT INTO users VALUES(?,?,?,?,?,?,?)").run(
    crypto.randomUUID(),
    role,
    role,
    await hashPassword("Password123!"),
    role,
    1,
    stamp,
  );
const login = async (username: string) =>
  "Bearer " +
  (
    await request(app)
      .post("/api/v1/auth/login")
      .send({ username, password: "Password123!" })
  ).body.data.accessToken;
const admin = await login("admin"),
  viewer = await login("viewer");
const post = (url: string, body: object = {}) =>
  request(app)
    .post("/api/v1" + url)
    .set("Authorization", admin)
    .send(body);
const get = (url: string, token = viewer) =>
  request(app)
    .get("/api/v1" + url)
    .set("Authorization", token);
const del = (url: string) =>
  request(app)
    .delete("/api/v1" + url)
    .set("Authorization", admin);
const sample = path.join(root, "sample.mp4");
execFileSync("ffmpeg", [
  "-v",
  "error",
  "-f",
  "lavfi",
  "-i",
  "color=s=160x90:d=1",
  "-c:v",
  "libx264",
  sample,
]);
const bytes = fs.readFileSync(sample);
after(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});
test("administración completa, catálogo, jerarquía, publicación y permisos", async () => {
  assert.equal((await request(app).get("/api/v1/series")).status, 401);
  assert.equal(
    (
      await request(app)
        .post("/api/v1/admin/series")
        .set("Authorization", viewer)
        .send({ title: "No" })
    ).status,
    403,
  );
  const created = await post("/admin/series", {
    title: "Serie de prueba",
    description: "Historia",
    year: 2025,
    genres: ["Drama"],
  });
  assert.equal(created.status, 201);
  const series = created.body.data.id;
  assert.equal((await get("/series")).body.data.length, 0);
  assert.equal((await get("/series?manage=true", viewer)).body.data.length, 0);
  assert.equal((await get("/series?manage=true", admin)).body.data.length, 1);
  assert.equal((await get(`/series/${series}`)).status, 404);
  assert.equal((await post(`/admin/series/${series}/publish`)).status, 409);
  const season = (
    await post(`/admin/series/${series}/seasons`, {
      number: 1,
      title: "Primera",
    })
  ).body.data.id;
  assert.equal(
    (await post(`/admin/series/${series}/seasons`, { number: 1 })).status,
    409,
  );
  assert.equal((await post(`/admin/seasons/${season}/publish`)).status, 409);
  const episode = (
    await post(`/admin/seasons/${season}/episodes`, {
      number: 1,
      title: "Piloto",
    })
  ).body.data.id;
  assert.equal(
    (
      await post(`/admin/seasons/${season}/episodes`, {
        number: 1,
        title: "Duplicado",
      })
    ).status,
    409,
  );
  assert.equal((await post(`/admin/episodes/${episode}/publish`)).status, 409);
  assert.equal((await get(`/episodes/${episode}`)).status, 404);
  const upload = (
    await post("/admin/uploads", {
      episodeId: episode,
      fileName: "chapter.mkv.mp4",
      fileSize: bytes.length,
    })
  ).body.data.uploadId;
  assert.equal((await del(`/admin/series/${series}`)).status, 409);
  assert.equal(
    (
      await request(app)
        .patch(`/api/v1/admin/uploads/${upload}`)
        .set("Authorization", admin)
        .set("Content-Type", "application/octet-stream")
        .set("Upload-Offset", "0")
        .send(bytes)
    ).status,
    204,
  );
  assert.equal((await post(`/admin/uploads/${upload}/complete`)).status, 200);
  assert.equal((await post(`/admin/episodes/${episode}/publish`)).status, 200);
  assert.equal((await get(`/episodes/${episode}`)).status, 404);
  assert.equal((await post(`/admin/seasons/${season}/publish`)).status, 200);
  assert.equal((await get(`/episodes/${episode}`)).status, 404);
  assert.equal((await post(`/admin/series/${series}/publish`)).status, 200);
  const signed = await request(app)
    .post(`/api/v1/episodes/${episode}/playback-token`)
    .set("Authorization", viewer);
  assert.equal(signed.status, 200);
  await post(`/admin/series/${series}/unpublish`);
  await post(`/admin/seasons/${season}/unpublish`);
  assert.equal((await get(`/episodes/${episode}/poster`)).status,404);
  assert.equal((await post(`/admin/episodes/${episode}/publish?includeParents=true`)).status,200);
  const thumbnail = await get(`/episodes/${episode}/poster`);
  assert.equal(thumbnail.status,200);
  assert.match(thumbnail.headers["content-type"], /image\/jpeg/);
  const stream = signed.body.data.streamUrl;
  assert.equal((await request(app).head(stream)).status, 200);
  const part = await request(app).get(stream).set("Range", "bytes=0-15");
  assert.equal(part.status, 206);
  assert.equal(part.headers["content-length"], "16");
  assert.equal(
    (await request(app).get(stream).set("Range", "bytes=999999999-")).status,
    416,
  );
  assert.equal(
    (await request(app).get(`/api/v1/episodes/${episode}/stream?token=invalid`))
      .status,
    401,
  );
  assert.equal(
    (await request(app).get(stream.replace("/episodes/", "/movies/"))).status,
    401,
  );
  assert.equal(
    (
      await request(app)
        .put(`/api/v1/episodes/${episode}/progress`)
        .set("Authorization", viewer)
        .send({ positionSeconds: 0.5, completed: false })
    ).status,
    200,
  );
  assert.equal(
    (await get(`/episodes/${episode}/progress`)).body.data.positionSeconds,
    0.5,
  );
  assert.equal(
    (await get(`/episodes/${episode}/progress`, admin)).body.data
      .positionSeconds,
    0,
  );
  assert.equal(
    (await get(`/series/${series}/watch`)).body.data[0].positionSeconds,
    0.5,
  );
  assert.equal(
    (
      await request(app)
        .put(`/api/v1/episodes/${episode}/progress`)
        .set("Authorization", viewer)
        .send({ positionSeconds: 9999, completed: true })
    ).status,
    200,
  );
  assert.equal(
    (await get(`/episodes/${episode}/progress`)).body.data.positionSeconds,
    1,
  );
  assert.equal(
    (await get(`/series/${series}/watch`)).body.data[0].completed,
    true,
  );
  const catalog = await get("/series?search=prueba&limit=1");
  assert.equal(catalog.body.meta.total, 1);
  assert.equal(catalog.body.data[0].title, "Serie de prueba");
  assert.equal((await get(`/series/${series}/seasons`)).body.data.length, 1);
  assert.equal(
    (await get(`/seasons/${season}/episodes`)).body.data[0].id,
    episode,
  );
  assert.equal((await get(`/episodes/${episode}`)).body.data.videoReady, true);
  for (const kind of ["series", "seasons", "episodes"]) {
    const id =
      kind === "series" ? series : kind === "seasons" ? season : episode;
    assert.equal(
      (
        await request(app)
          .delete(`/api/v1/admin/${kind}/${id}`)
          .set("Authorization", viewer)
      ).status,
      403,
    );
  }
  await request(app)
    .post(`/api/v1/series/${series}/favorite`)
    .set("Authorization", viewer);
  assert.equal((await get("/me/series-favorites")).body.data.length, 1);
  assert.equal((await get("/me/series-favorites", admin)).body.data.length, 0);
  await post(`/admin/seasons/${season}/unpublish`);
  assert.equal((await request(app).get(stream)).status, 404);
  assert.equal((await get(`/series/${series}/watch`)).body.data.length, 0);
  assert.equal((await get(`/episodes/${episode}`)).status, 404);
  assert.equal((await get(`/seasons/${season}/episodes`)).status, 404);
  await post(`/admin/seasons/${season}/publish`);
  await post(`/admin/series/${series}/unpublish`);
  assert.equal((await get(`/episodes/${episode}`)).status, 404);
  assert.equal((await get("/me/series-favorites")).body.data.length, 0);
  await post(`/admin/series/${series}/publish`);
  assert.equal(
    (
      await request(app)
        .patch(`/api/v1/admin/episodes/${episode}`)
        .set("Authorization", admin)
        .send({ title: "Piloto editado", number: 2 })
    ).status,
    200,
  );
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jO4sAAAAASUVORK5CYII=",
    "base64",
  );
  assert.equal(
    (
      await request(app)
        .post(`/api/v1/admin/series/${series}/poster`)
        .set("Authorization", admin)
        .attach("poster", png, "poster.png")
    ).status,
    201,
  );
  assert.equal((await get(`/series/${series}/poster`)).status, 200);
  db.exec(
    "UPDATE sessions SET revoked_at='2026-01-01' WHERE user_id IN (SELECT id FROM users WHERE username='viewer')",
  );
  assert.equal((await request(app).get(stream)).status, 401);
  const file = db
    .prepare(
      "SELECT m.video_path FROM media_assets m JOIN episodes e ON e.media_id=m.id WHERE e.id=?",
    )
    .get(episode).video_path;
  const poster = db
    .prepare("SELECT poster_path FROM series WHERE id=?")
    .get(series).poster_path;
  assert.equal((await del(`/admin/series/${series}`)).status, 204);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(poster), false);
  assert.equal(db.prepare("SELECT count(*) AS n FROM episodes").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM media_assets").get().n, 0);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM series_favorites").get().n,
    0,
  );
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});
test("limpieza durable no elimina archivos fuera del almacenamiento", () => {
  const outside = path.join(root, "outside.mp4");
  fs.writeFileSync(outside, "conservar");
  db.prepare("INSERT INTO file_deletions(path,kind) VALUES(?,'video')").run(
    outside,
  );
  cleanSeriesFiles();
  assert.equal(fs.readFileSync(outside, "utf8"), "conservar");
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM file_deletions").get().n,
    1,
  );
});
