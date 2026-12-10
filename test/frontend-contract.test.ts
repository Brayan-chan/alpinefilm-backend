import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { stripTypeScriptTypes } from "node:module";
// Run with FRONTEND_PATH=/path/to/alpinefilm to test the actual mobile API client.
test(
  "cliente móvil contra API real: login, refresh concurrente, logout, archivos y errores",
  { skip: !process.env.FRONTEND_PATH, timeout: 20000 },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "alpinefilm-contract-"));
    Object.assign(process.env, {
      NODE_ENV: "test",
      DATABASE_PATH: path.join(root, "db.sqlite"),
      VIDEO_DIR: path.join(root, "videos"),
      POSTER_DIR: path.join(root, "posters"),
      SUBTITLE_DIR: path.join(root, "subtitles"),
      UPLOAD_DIR: path.join(root, "uploads"),
      JWT_ACCESS_SECRET: crypto.randomBytes(32).toString("hex"),
      JWT_PLAYBACK_SECRET: crypto.randomBytes(32).toString("hex"),
      REGISTRATION_INVITE_CODE: "private-contract-invite",
      MIN_FREE_BYTES: "0",
      ACCESS_TOKEN_TTL: "1s",
    });
    const { app } = await import("../src/app.js"),
      { db } = await import("../src/db.js"),
      { hashPassword } = await import("../src/security.js");
    db.prepare("INSERT INTO users VALUES(?,?,?,?,?,?,?)").run(
      crypto.randomUUID(),
      "admin",
      "Admin",
      await hashPassword("Password123!"),
      "admin",
      1,
      new Date().toISOString(),
    );
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address() as { port: number };
    process.env.EXPO_PUBLIC_API_URL = `http://127.0.0.1:${address.port}/api/v1`;

    try {
      const source = fs.readFileSync(
        path.join(process.env.FRONTEND_PATH!, "src/api/client.ts"),
        "utf8",
      );
      // Replace only native SecureStore persistence; HTTP and client logic are real.
      const storage = `let stored=null; export async function saveSession(s){stored=JSON.parse(JSON.stringify(s));} export async function readSession(){return stored;} export async function clearSession(){stored=null;}`;
      fs.writeFileSync(path.join(root, "storage.mjs"), storage);
      const compiled = stripTypeScriptTypes(source, {
        mode: "transform",
      }).replace(/(['"])\.\.\/auth\/session\1/, '"./storage.mjs"');
      fs.writeFileSync(path.join(root, "client.mjs"), compiled);

      const { api, mediaUrl } = await import(
        pathToFileURL(path.join(root, "client.mjs")).href
      );
      assert.equal((await api.health()).ok, true);
      await assert.rejects(
        api.login("admin", "IncorrectPassword"),
        /incorrectos/,
      );
      const session = await api.login("admin", "Password123!");
      assert.equal(session.user.role, "admin");
      assert.equal((await api.restore()).user.id, session.user.id);
      const m = await api.createMovie({
        title: "Contrato",
        description: "",
        genres: [],
        year: null,
      });
      assert.equal(m.status, "draft");
      assert.equal((await api.movies()).meta.total, 1);
      // Force all parallel requests to encounter an invalid access JWT, keeping
      // the persisted refresh token intact. Only one refresh rotation may occur.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      const values = await Promise.all([
        api.movies(),
        api.config(),
        api.users(),
      ]);
      assert.equal(values[0].meta.total, 1);
      assert.equal(
        db.prepare("SELECT count(*) AS n FROM refresh_tokens").get().n,
        2,
      );
      assert.equal(
        db
          .prepare(
            "SELECT count(*) AS n FROM refresh_tokens WHERE revoked_at IS NULL",
          )
          .get().n,
        1,
      );
      assert.equal(
        mediaUrl("/api/v1/movies/x/poster"),
        `http://127.0.0.1:${address.port}/api/v1/movies/x/poster`,
      );
      assert.throws(() => mediaUrl("https://another-server.test/secret"));
      const u = await api.createUpload(m.id, "x.mp4", 4);
      assert.equal(
        await api.uploadChunk(u.uploadId, 0, new Uint8Array([1, 2, 3, 4])),
        4,
      );
      assert.equal((await api.upload(u.uploadId)).offset, 4);
      await api.cancelUpload(u.uploadId);
      await api.deleteMovie(m.id);
      assert.equal((await api.movies()).data.length, 0);
      const series = await api.saveSeriesContent("series", {
        title: "Serie contrato",
        description: "",
        year: null,
        genres: [],
      });
      assert.equal((await api.series("", 1, true)).meta.total, 1);
      assert.equal((await api.series()).meta.total, 0);
      const season = await api.saveSeriesContent(
        "seasons",
        { number: 1 },
        undefined,
        series.id,
      );
      const episode = await api.saveSeriesContent(
        "episodes",
        { number: 1, title: "Piloto" },
        undefined,
        season.id,
      );
      assert.equal((await api.seasons(series.id))[0].id, season.id);
      assert.equal((await api.episodes(season.id))[0].id, episode.id);
      const episodeUpload = await api.createEpisodeUpload(
        episode.id,
        "chapter.mkv.mp4",
        4,
      );
      assert.equal(
        (await api.episodeUploads())[0].uploadId,
        episodeUpload.uploadId,
      );
      await api.cancelUpload(episodeUpload.uploadId);
      const file=path.join(root,"videos","contract-episode.mp4");
      fs.writeFileSync(file,"stream-contract");
      const mediaId=db.prepare("SELECT media_id FROM episodes WHERE id=?").get(episode.id).media_id;
      const {saveVideo}=await import("../src/video-assets.js");
      saveVideo(mediaId,file,15,{duration:100,videoCodec:"h264",audioCodec:null,width:160,height:90});
      await api.publishSeriesContent("episodes",episode.id,true);
      await api.publishSeriesContent("seasons",season.id,true);
      await api.publishSeriesContent("series",series.id,true);
      await api.saveProgress(episode.id,42,100,false,"episode");
      assert.equal((await api.episodeProgress(episode.id)).positionSeconds,42);
      assert.equal((await api.seriesWatch(series.id))[0].positionSeconds,42);
      const playback=await api.playback(episode.id,"episode");
      assert.match(playback.streamUrl,/\/episodes\//);
      const stream=await fetch(mediaUrl(playback.streamUrl),{headers:{Range:"bytes=0-5"}});
      assert.equal(stream.status,206);
      assert.equal(await stream.text(),"stream");

      await api.deleteSeriesContent("series", series.id);
      assert.equal((await api.series("", 1, true)).meta.total, 0);
      await api.logout();
      assert.equal(await api.restore(), null);
      await assert.rejects(api.movies(), /Sesión/);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
