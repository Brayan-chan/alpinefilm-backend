import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test, { after } from "node:test";
import request from "supertest";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "alpinefilm-test-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  REGISTRATION_ENABLED: "true",
  DATABASE_PATH: path.join(root, "test.sqlite"),
  VIDEO_DIR: path.join(root, "videos"),
  POSTER_DIR: path.join(root, "posters"),
  SUBTITLE_DIR: path.join(root, "subtitles"),
  UPLOAD_DIR: path.join(root, "uploads"),
  JWT_ACCESS_SECRET: crypto.randomBytes(32).toString("hex"),
  JWT_PLAYBACK_SECRET: crypto.randomBytes(32).toString("hex"),
  REGISTRATION_INVITE_CODE: "private-test-invite-2026",
  MIN_FREE_BYTES: "0",
});
const { app } = await import("../src/app.js");
const { db } = await import("../src/db.js");
const { hashPassword } = await import("../src/security.js");
const { busyMovies, recoverUploads } = await import("../src/uploads.js");
const { parseRange, probe } = await import("../src/media.js");
const movieFile = path.join(root, "sample.mp4");
execFileSync("ffmpeg", [
  "-loglevel",
  "error",
  "-f",
  "lavfi",
  "-i",
  "color=c=black:s=160x90:d=1",
  "-c:v",
  "libx264",
  "-pix_fmt",
  "yuv420p",
  "-movflags",
  "+faststart",
  movieFile,
]);
const video = fs.readFileSync(movieFile),
  adminId = crypto.randomUUID();
db.prepare("INSERT INTO users VALUES(?,?,?,?,?,?,?)").run(
  adminId,
  "admin",
  "Admin",
  await hashPassword("Password123!"),
  "admin",
  1,
  new Date().toISOString(),
);
let admin: string,
  viewer: string,
  viewerId: string,
  movieId: string,
  playbackUrl: string,
  refresh: string;
async function createMovie(title = "Película de prueba") {
  const r = await request(app)
    .post("/api/v1/admin/movies")
    .set("Authorization", admin)
    .send({ title, genres: ["Drama"] });
  assert.equal(r.status, 201);
  return r.body.data.id as string;
}
async function createUpload(id: string, bytes = video, extra = {}) {
  const r = await request(app)
    .post("/api/v1/admin/uploads")
    .set("Authorization", admin)
    .send({
      movieId: id,
      fileName: "test.mp4",
      fileSize: bytes.length,
      mimeType: "video/mp4",
      ...extra,
    });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.data.uploadId as string;
}
async function chunk(id: string, bytes = video, offset = 0) {
  return request(app)
    .patch(`/api/v1/admin/uploads/${id}`)
    .set("Authorization", admin)
    .set("Content-Type", "application/offset+octet-stream")
    .set("Upload-Offset", String(offset))
    .send(bytes);
}
test("salud, login, registro y permisos", async () => {
  assert.equal((await request(app).get("/api/v1/health")).body.data.ok, true);
  const a = await request(app)
    .post("/api/v1/auth/login")
    .send({ username: "admin", password: "Password123!" });
  assert.equal(a.status, 200);
  admin = `Bearer ${a.body.data.accessToken}`;
  const v = await request(app).post("/api/v1/auth/register").send({
    username: "amigo",
    displayName: "Amigo",
    password: "Password123!",
    inviteCode: process.env.REGISTRATION_INVITE_CODE,
    role: "admin",
  });
  assert.equal(v.status, 201);
  assert.equal(v.body.data.user.role, "viewer");
  viewer = `Bearer ${v.body.data.accessToken}`;
  viewerId = v.body.data.user.id;
  refresh = v.body.data.refreshToken;
  assert.equal(
    (await request(app).get("/api/v1/admin/users").set("Authorization", viewer))
      .status,
    403,
  );
  const me = await request(app)
    .get("/api/v1/auth/me")
    .set("Authorization", viewer);
  assert.equal(me.body.data.id, viewerId);
  assert.equal(me.body.data.displayName, "Amigo");
});
test("validación, metadatos y película ausente", async () => {
  assert.equal(
    (
      await request(app)
        .get("/api/v1/movies?page=bad")
        .set("Authorization", admin)
    ).status,
    400,
  );
  assert.equal(
    (
      await request(app)
        .post("/api/v1/admin/movies")
        .set("Authorization", admin)
        .send({ title: "" })
    ).status,
    400,
  );
  movieId = await createMovie();
  const edit = await request(app)
    .patch(`/api/v1/admin/movies/${movieId}`)
    .set("Authorization", admin)
    .send({ year: 2000, contentRating: "B" });
  assert.equal(edit.body.data.contentRating, "B");
  assert.deepEqual(edit.body.data.genres, ["Drama"]);
  const clear = await request(app)
    .patch(`/api/v1/admin/movies/${movieId}`)
    .set("Authorization", admin)
    .send({ year: null, contentRating: null });
  assert.equal(clear.body.data.year, null);
  assert.equal(
    (
      await request(app)
        .post(`/api/v1/admin/movies/${crypto.randomUUID()}/unpublish`)
        .set("Authorization", admin)
    ).status,
    404,
  );
  assert.equal(
    (
      await request(app)
        .get(`/api/v1/movies/${movieId}`)
        .set("Authorization", viewer)
    ).status,
    404,
  );
});
test("subida real, offset, bloqueo, checksum, duración y rangos", async () => {
  const id = await createUpload(movieId, video, {
    sha256: crypto
      .createHash("sha256")
      .update(video)
      .digest("hex")
      .toUpperCase(),
  });
  assert.equal(
    (
      await request(app)
        .post("/api/v1/admin/uploads")
        .set("Authorization", admin)
        .send({
          movieId,
          fileName: "x.mp4",
          fileSize: video.length,
          mimeType: "video/mp4",
        })
    ).status,
    409,
  );
  assert.equal((await chunk(id, video, 10)).status, 409);
  busyMovies.add(movieId);
  assert.equal((await chunk(id)).status, 409);
  busyMovies.delete(movieId);
  const split = Math.floor(video.length / 2);
  assert.equal((await chunk(id, video.subarray(0, split))).status, 204);
  assert.equal(
    (
      await request(app)
        .head(`/api/v1/admin/uploads/${id}`)
        .set("Authorization", admin)
    ).headers["upload-offset"],
    String(split),
  );
  assert.equal(
    (
      await request(app)
        .post(`/api/v1/admin/uploads/${id}/complete`)
        .set("Authorization", admin)
    ).status,
    409,
  );
  assert.equal((await chunk(id, video.subarray(split), split)).status, 204);
  const complete = await request(app)
    .post(`/api/v1/admin/uploads/${id}/complete`)
    .set("Authorization", admin);
  assert.equal(complete.status, 200, JSON.stringify(complete.body));
  assert.ok(complete.body.data.durationSeconds > 0);
  assert.equal(
    (
      await request(app)
        .post(`/api/v1/admin/movies/${movieId}/publish`)
        .set("Authorization", admin)
    ).status,
    200,
  );
  const token = await request(app)
    .post(`/api/v1/movies/${movieId}/playback-token`)
    .set("Authorization", viewer);
  playbackUrl = token.body.data.streamUrl;
  const r = await request(app).get(playbackUrl).set("Range", "bytes=2-5");
  assert.equal(r.status, 206);
  assert.equal(r.headers["content-range"], `bytes 2-5/${video.length}`);
  assert.deepEqual(r.body, video.subarray(2, 6));
  for (const range of [
    "bytes=-",
    "bytes=-0",
    "bytes=99999999-",
    "bytes=5-2",
    "bytes=1-2,4-5",
  ])
    assert.equal(
      (await request(app).get(playbackUrl).set("Range", range)).status,
      416,
      range,
    );
  assert.equal(
    (await request(app).head(playbackUrl)).headers["content-length"],
    String(video.length),
  );
  assert.equal(
    (await request(app).get(playbackUrl).set("Range", "bytes=-4")).headers[
      "content-length"
    ],
    "4",
  );
});
test("rechaza un falso MP4 y permite cancelar", async () => {
  const m = await createMovie("Inválida"),
    bytes = Buffer.from("not a movie"),
    id = await createUpload(m, bytes);
  await chunk(id, bytes);
  assert.equal(
    (
      await request(app)
        .post(`/api/v1/admin/uploads/${id}/complete`)
        .set("Authorization", admin)
    ).status,
    422,
  );
  assert.equal(
    (
      await request(app)
        .post(`/api/v1/admin/movies/${m}/publish`)
        .set("Authorization", admin)
    ).status,
    409,
  );
  assert.equal(
    (
      await request(app)
        .delete(`/api/v1/admin/uploads/${id}`)
        .set("Authorization", admin)
    ).status,
    204,
  );
  assert.equal(
    db.prepare("SELECT status FROM movies WHERE id=?").get(m).status,
    "draft",
  );
});
test("progreso, favoritos y visibilidad al ocultar", async () => {
  assert.equal(
    (
      await request(app)
        .put(`/api/v1/movies/${movieId}/progress`)
        .set("Authorization", viewer)
        .send({ positionSeconds: 0.4, durationSeconds: 1 })
    ).status,
    200,
  );
  await request(app)
    .post(`/api/v1/movies/${movieId}/favorite`)
    .set("Authorization", viewer);
  assert.equal(
    (await request(app).get("/api/v1/me/progress").set("Authorization", viewer))
      .body.data[0].movie.id,
    movieId,
  );
  assert.equal(
    (
      await request(app)
        .get("/api/v1/me/favorites")
        .set("Authorization", viewer)
    ).body.data.length,
    1,
  );
  await request(app)
    .post(`/api/v1/admin/movies/${movieId}/unpublish`)
    .set("Authorization", admin);
  assert.equal(
    (
      await request(app)
        .get("/api/v1/me/favorites")
        .set("Authorization", viewer)
    ).body.data.length,
    0,
  );
  assert.equal(
    (await request(app).get("/api/v1/me/progress").set("Authorization", viewer))
      .body.data.length,
    0,
  );
  assert.equal((await request(app).get(playbackUrl)).status, 404);
  assert.equal(
    (
      await request(app)
        .post(`/api/v1/movies/${movieId}/favorite`)
        .set("Authorization", viewer)
    ).status,
    404,
  );
  await request(app)
    .post(`/api/v1/admin/movies/${movieId}/publish`)
    .set("Authorization", admin);
});
test("rotación y logout revocan acceso y playback", async () => {
  const r = await request(app)
    .post("/api/v1/auth/refresh")
    .send({ refreshToken: refresh });
  assert.equal(r.status, 200);
  assert.equal(
    (
      await request(app)
        .post("/api/v1/auth/refresh")
        .send({ refreshToken: refresh })
    ).status,
    401,
  );
  await request(app)
    .post("/api/v1/auth/logout")
    .send({ refreshToken: r.body.data.refreshToken });
  assert.equal(
    (await request(app).get("/api/v1/auth/me").set("Authorization", viewer))
      .status,
    401,
  );
  assert.equal((await request(app).get(playbackUrl)).status, 401);
});
test("administración, última cuenta admin y subtítulos", async () => {
  assert.equal(
    (
      await request(app)
        .delete(`/api/v1/admin/users/${adminId}`)
        .set("Authorization", admin)
    ).status,
    409,
  );
  const sub = await request(app)
    .post(`/api/v1/admin/movies/${movieId}/subtitles`)
    .set("Authorization", admin)
    .field("language", "es")
    .field("label", "Español")
    .attach(
      "subtitle",
      Buffer.from("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHola\n"),
      "test.vtt",
    );
  assert.equal(sub.status, 201);
  const list = await request(app)
    .get(`/api/v1/movies/${movieId}/subtitles`)
    .set("Authorization", admin);
  assert.equal(list.body.data.length, 1);
  assert.equal(
    (await request(app).get(list.body.data[0].url).set("Authorization", admin))
      .status,
    200,
  );
  assert.equal(
    (await request(app).get("/api/v1/storage").set("Authorization", admin))
      .status,
    200,
  );
  assert.equal(
    (
      await request(app)
        .get("/api/v1/movies?genre=Drama&sort=title")
        .set("Authorization", admin)
    ).body.meta.total >= 1,
    true,
  );
});
test("recuperación de finalización interrumpida y caducidad", async () => {
  const m = await createMovie(),
    id = await createUpload(m);
  await chunk(id);
  const u = db.prepare("SELECT * FROM uploads WHERE id=?").get(id),
    dest = path.join(process.env.VIDEO_DIR!, `${m}-${id}.mp4`);
  fs.renameSync(u.temporary_path, dest);
  db.prepare("UPDATE uploads SET status='finalizing' WHERE id=?").run(id);
  recoverUploads();
  assert.ok(fs.existsSync(u.temporary_path));
  assert.equal(
    db.prepare("SELECT status FROM uploads WHERE id=?").get(id).status,
    "pending",
  );
  db.prepare("UPDATE uploads SET expires_at='2000-01-01' WHERE id=?").run(id);
  recoverUploads();
  assert.equal(fs.existsSync(u.temporary_path), false);
  assert.equal(
    db.prepare("SELECT status FROM uploads WHERE id=?").get(id).status,
    "expired",
  );
});
test("editar un administrador no cambia su rol implícitamente", async () => {
  const r = await request(app)
    .patch(`/api/v1/admin/users/${adminId}`)
    .set("Authorization", admin)
    .send({ displayName: "Administrador" });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.role, "admin");
});
test("parser de rangos rechaza enteros inseguros", () => {
  assert.equal(parseRange("bytes=9007199254740992-", 100), null);
  assert.deepEqual(parseRange("bytes=0-999", 100), { start: 0, end: 99 });
});
test("un fragmento interrumpido se revierte y permite reanudar", async () => {
  const { request: httpRequest } = await import("node:http");
  const m = await createMovie("Interrupción"),
    id = await createUpload(m);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  try {
    const address = server.address() as { port: number };
    const req = httpRequest({
      host: "127.0.0.1",
      port: address.port,
      path: `/api/v1/admin/uploads/${id}`,
      method: "PATCH",
      headers: {
        Authorization: admin,
        "Content-Type": "application/offset+octet-stream",
        "Upload-Offset": "0",
        "Content-Length": String(video.length),
      },
    });
    req.on("error", () => {});
    req.write(video.subarray(0, Math.floor(video.length / 2)));
    const waitUntil = async (predicate: () => boolean) => {
      for (let i = 0; i < 100; i++) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("Timeout esperando escritura");
    };
    await waitUntil(() => busyMovies.has(m));
    // A second writer cannot enter while the first request is open.
    assert.equal((await chunk(id)).status, 409);
    req.destroy();
    await waitUntil(() => !busyMovies.has(m));
    const u = db.prepare("SELECT * FROM uploads WHERE id=?").get(id);
    assert.equal(u.received_bytes, 0);
    assert.equal(fs.statSync(u.temporary_path).size, 0);
    assert.equal((await chunk(id)).status, 204);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
after(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test("acepta MP4 con video MPEG-4 y audio MP3 sin exigir H264/AAC", async () => {
  const file = path.join(root, "other-codecs.mp4");
  execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=black:s=160x90:d=1",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=1",
    "-c:v",
    "mpeg4",
    "-c:a",
    "libmp3lame",
    "-shortest",
    file,
  ]);
  const result = await probe(file);
  assert.equal(result.videoCodec, "mpeg4");
  assert.equal(result.audioCodec, "mp3");
  assert.ok(result.duration > 0);
  const invalid = path.join(root, "fake-video.mp4");
  fs.writeFileSync(invalid, "not a video");
  await assert.rejects(probe(invalid), { code: "INVALID_VIDEO" });
});

test("prepara MPEG-TS llamado MP4 y conserva la subida cuando ffmpeg falla", async () => {
  const login = await request(app)
    .post("/api/v1/auth/login")
    .send({ username: "admin", password: "Password123!" });
  admin = `Bearer ${login.body.data.accessToken}`;
  const file = path.join(root, "transport.mp4");
  execFileSync("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=black:s=160x90:d=1",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=1",
    "-c:v",
    "libx264",
    "-c:a",
    "aac",
    "-f",
    "mpegts",
    file,
  ]);
  const bytes = fs.readFileSync(file);
  const m = await createMovie("Transport stream");
  const id = await createUpload(m, bytes);
  assert.equal((await chunk(id, bytes)).status, 204);
  const { config } = await import("../src/config.js");
  const executable = config.FFMPEG_PATH;
  config.FFMPEG_PATH = "/missing/ffmpeg";
  try {
    const failed = await request(app)
      .post(`/api/v1/admin/uploads/${id}/complete`)
      .set("Authorization", admin);
    assert.equal(failed.status, 503);
    assert.equal(failed.body.error.code, "FFMPEG_UNAVAILABLE");
    const pending = db.prepare("SELECT * FROM uploads WHERE id=?").get(id);
    assert.equal(pending.status, "pending");
    assert.deepEqual(fs.readFileSync(pending.temporary_path), bytes);
  } finally {
    config.FFMPEG_PATH = executable;
  }
  const result = await request(app)
    .post(`/api/v1/admin/uploads/${id}/complete`)
    .set("Authorization", admin);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const movie = db.prepare("SELECT * FROM movies WHERE id=?").get(m);
  const info = await probe(movie.video_path);
  assert.equal(info.transportStream, false);
  assert.equal(info.videoCodec, "h264");
  assert.equal(info.audioCodec, "aac");
  assert.equal(movie.file_size, fs.statSync(movie.video_path).size);
  assert.equal(fs.existsSync(path.join(config.uploadDir, `${id}.part`)), false);
});

test("recupera preparación interrumpida sin sustituir el original por un MP4 parcial", async () => {
  const m = await createMovie("Interrupted remux");
  const id = await createUpload(m);
  await chunk(id);
  const { config } = await import("../src/config.js");
  const dest = path.join(config.videoDir, `${m}-${id}.mp4`);
  fs.writeFileSync(dest, "partial output");
  fs.writeFileSync(dest + ".preparing.mp4", "partial preparation");
  db.prepare("UPDATE uploads SET status='finalizing' WHERE id=?").run(id);
  recoverUploads();
  const u = db.prepare("SELECT * FROM uploads WHERE id=?").get(id);
  assert.equal(u.status, "pending");
  assert.deepEqual(fs.readFileSync(u.temporary_path), video);
  assert.equal(fs.existsSync(dest), false);
  assert.equal(fs.existsSync(dest + ".preparing.mp4"), false);
});

test('MKV llamado .mkv.mp4 conserva dos audios y subtítulos; capítulos comparten subidas', async () => {
  const series = crypto.randomUUID(), season = crypto.randomUUID(), episode = crypto.randomUUID(), asset = crypto.randomUUID();
  const stamp = new Date().toISOString();
  db.prepare('INSERT INTO series(id,title,created_at,updated_at) VALUES(?,?,?,?)').run(series,'Serie',stamp,stamp);
  db.prepare('INSERT INTO seasons(id,series_id,number,created_at,updated_at) VALUES(?,?,1,?,?)').run(season,series,stamp,stamp);
  db.prepare('INSERT INTO media_assets(id,updated_at) VALUES(?,?)').run(asset,stamp);
  db.prepare('INSERT INTO episodes(id,season_id,media_id,number,title,created_at,updated_at) VALUES(?,?,?,1,?,?,?)').run(episode,season,asset,'Capítulo',stamp,stamp);
  assert.throws(() => db.prepare('INSERT INTO seasons(id,series_id,number,created_at,updated_at) VALUES(?,?,1,?,?)').run(crypto.randomUUID(),series,stamp,stamp));
  const file = path.join(root,'capitulo1.mkv.mp4'), sub = path.join(root,'sample.srt');
  fs.writeFileSync(sub,'1\n00:00:00,000 --> 00:00:00,800\nHola\n');
  execFileSync('ffmpeg',['-v','error','-i',movieFile,'-f','lavfi','-i','sine=duration=1','-i',sub,
    '-map','0:v','-map','1:a','-map','1:a','-map','2:s','-c:v','copy','-c:a','aac','-c:s','srt','-f','matroska',file]);
  assert.equal((await probe(file,true)).container,'matroska');
  const bytes = fs.readFileSync(file);
  const r = await request(app).post('/api/v1/admin/uploads').set('Authorization',admin)
    .send({episodeId:episode,fileName:'capitulo1.mkv.mp4',fileSize:bytes.length,mimeType:'video/mp4'});
  assert.equal(r.status,201,JSON.stringify(r.body));
  const id = r.body.data.uploadId;
  assert.equal(r.body.data.episodeId,episode);
  assert.equal(r.body.data.movieId,undefined);
  assert.equal((await chunk(id,bytes)).status,204);
  const result = await request(app).post(`/api/v1/admin/uploads/${id}/complete?async=true`).set('Authorization',admin);
  assert.equal(result.status,202);
  const deadline = Date.now()+15000;
  let job: any;
  do {
    await new Promise(r => setTimeout(r,25));
    job = db.prepare('SELECT * FROM preparation_jobs WHERE upload_id=?').get(id);
  } while (['running','queued'].includes(job.status) && Date.now()<deadline);
  assert.equal(job.status,'completed',JSON.stringify(job));
  const saved = db.prepare('SELECT * FROM media_assets WHERE id=?').get(asset);
  const info = await probe(saved.video_path);
  assert.equal(info.container,'mp4');
  assert.equal(info.audioTracks,2);
  assert.deepEqual(info.subtitleCodecs,['mov_text']);
  assert.equal(db.prepare('SELECT status FROM episodes WHERE id=?').get(episode).status,'hidden');
  assert.equal(db.prepare('SELECT id FROM movies WHERE id=?').get(episode),undefined);
  assert.equal(fs.existsSync(db.prepare('SELECT temporary_path FROM uploads WHERE id=?').get(id).temporary_path),false);
});

test('cola recupera reinicio, conserva fallos y permite reintentar', async () => {
  const m = await createMovie('Cola recuperada'), id = await createUpload(m);
  await chunk(id);
  db.prepare("INSERT INTO preparation_jobs VALUES(?,'running',NULL,NULL,?)").run(id,new Date().toISOString());
  db.prepare("UPDATE uploads SET status='finalizing' WHERE id=?").run(id);
  recoverUploads();
  assert.equal(db.prepare('SELECT status FROM preparation_jobs WHERE upload_id=?').get(id).status,'queued');
  const { drainPreparations } = await import('../src/uploads.js');
  await drainPreparations();
  assert.equal(db.prepare('SELECT status FROM preparation_jobs WHERE upload_id=?').get(id).status,'completed');
  assert.equal(db.prepare('SELECT video_path FROM movies WHERE id=?').get(m).video_path,
    db.prepare('SELECT video_path FROM media_assets WHERE id=?').get(m).video_path);
  const bad = Buffer.from('not a video'), badMovie = await createMovie('Inválido'), badId = await createUpload(badMovie,bad);
  await chunk(badId,bad);
  db.prepare("INSERT INTO preparation_jobs VALUES(?,'queued',NULL,NULL,?)").run(badId,new Date().toISOString());
  await drainPreparations();
  assert.equal(db.prepare('SELECT status FROM preparation_jobs WHERE upload_id=?').get(badId).status,'failed');
  const u = db.prepare('SELECT * FROM uploads WHERE id=?').get(badId);
  assert.equal(u.status,'pending');
  assert.deepEqual(fs.readFileSync(u.temporary_path),bad);
  assert.equal((await request(app).delete(`/api/v1/admin/uploads/${badId}`).set('Authorization',admin)).status,204);
  assert.equal(db.prepare('SELECT * FROM preparation_jobs WHERE upload_id=?').get(badId),undefined);
});

test('rechaza propietario ambiguo y conserva película en MKV fallido', async () => {
  const m = await createMovie('Propietario');
  const r = await request(app).post('/api/v1/admin/uploads').set('Authorization',admin)
    .send({movieId:m,episodeId:crypto.randomUUID(),fileName:'a.mkv',fileSize:1});
  assert.equal(r.status,400);
  const file = path.join(root,'capitulo1.mkv.mp4'), bytes=fs.readFileSync(file);
  const id = await createUpload(m,bytes,{fileName:'a.mkv',mimeType:'video/x-matroska'});
  await chunk(id,bytes);
  const { config } = await import('../src/config.js');
  const previous = config.FFMPEG_PATH;
  config.FFMPEG_PATH='/missing/ffmpeg';
  try {
    const failed = await request(app).post(`/api/v1/admin/uploads/${id}/complete`).set('Authorization',admin);
    assert.equal(failed.status,503);
    assert.deepEqual(fs.readFileSync(db.prepare('SELECT temporary_path FROM uploads WHERE id=?').get(id).temporary_path),bytes);
  } finally { config.FFMPEG_PATH=previous; }
  const completed = await request(app).post(`/api/v1/admin/uploads/${id}/complete`).set('Authorization',admin);
  assert.equal(completed.status,200,JSON.stringify(completed.body));
});

test('capítulos: unicidad, propiedad de videos y progreso independiente', () => {
  const episode = db.prepare('SELECT * FROM episodes LIMIT 1').get();
  const stamp = new Date().toISOString();
  const asset = crypto.randomUUID();
  db.prepare('INSERT INTO media_assets(id,updated_at) VALUES(?,?)').run(asset,stamp);
  assert.throws(() => db.prepare('INSERT INTO episodes(id,season_id,media_id,number,title,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
    .run(crypto.randomUUID(),episode.season_id,asset,episode.number,'Duplicado',stamp,stamp));
  const movie = db.prepare('SELECT id FROM movies LIMIT 1').get();
  assert.throws(() => db.prepare('INSERT INTO episodes(id,season_id,media_id,number,title,created_at,updated_at) VALUES(?,?,?,?,?,?,?)')
    .run(crypto.randomUUID(),episode.season_id,movie.id,2,'Otro',stamp,stamp));
  db.prepare('INSERT INTO episode_progress VALUES(?,?,?,?,?,?)').run(adminId,episode.id,10,100,0,stamp);
  db.prepare('INSERT INTO episode_progress VALUES(?,?,?,?,?,?)').run(viewerId,episode.id,90,100,0,stamp);
  assert.equal(db.prepare('SELECT position_seconds FROM episode_progress WHERE user_id=? AND episode_id=?').get(adminId,episode.id).position_seconds,10);
  assert.equal(db.prepare('SELECT position_seconds FROM episode_progress WHERE user_id=? AND episode_id=?').get(viewerId,episode.id).position_seconds,90);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});
