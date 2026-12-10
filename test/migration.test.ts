import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import test from "node:test";
for (const existingV1 of [false, true])
  test(`migra Lenovo ${existingV1 ? "v1" : "legacy"} conservando usuarios, películas y progreso`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "alpinefilm-migrate-"));
    const database = path.join(root, "db.sqlite");
    const old = new DatabaseSync(database);
    old.exec(
      fs.readFileSync(
        new URL("./fixtures/legacy-schema.sql", import.meta.url),
        "utf8",
      ),
    );
    old
      .prepare("INSERT INTO users VALUES(?,?,?,?,?,?,?)")
      .run(
        "user1",
        "brayan",
        "Brayan",
        "existing-password-hash",
        "admin",
        1,
        "2026-01-01",
      );
    old
      .prepare("INSERT INTO refresh_tokens VALUES(?,?,?,?,?,?)")
      .run(
        "refresh1",
        "user1",
        "existing-token-hash",
        "2030-01-01",
        null,
        "2026-01-01",
      );
    old
      .prepare(
        "INSERT INTO movies(id,title,status,created_at,updated_at) VALUES(?,?,?,?,?)",
      )
      .run("movie1", "Existente", "hidden", "2026-01-01", "2026-01-01");
    old
      .prepare("INSERT INTO playback_progress VALUES(?,?,?,?,?,?)")
      .run("user1", "movie1", 42, 600, 0, "2026-01-01");
    old
      .prepare("INSERT INTO favorites VALUES(?,?,?)")
      .run("user1", "movie1", "2026-01-01");
    old
      .prepare("INSERT INTO subtitles VALUES(?,?,?,?,?,?,?)")
      .run(
        "sub1",
        "movie1",
        "es",
        "Español",
        "/existing/sub.vtt",
        "vtt",
        "2026-01-01",
      );
    old
      .prepare("INSERT INTO uploads VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(
        "upload1",
        "movie1",
        "a.mp4",
        "/existing/a.part",
        100,
        42,
        "video/mp4",
        null,
        "pending",
        "2030-01-01",
        "2026-01-01",
        "2026-01-01",
      );
    if (existingV1) {
      old.exec(
        "CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),expires_at TEXT NOT NULL,revoked_at TEXT); ALTER TABLE refresh_tokens ADD COLUMN session_id TEXT REFERENCES sessions(id); CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL); INSERT INTO schema_migrations VALUES(1,'2026-01-01');",
      );
      old
        .prepare("INSERT INTO sessions VALUES(?,?,?,NULL)")
        .run("session1", "user1", "2030-01-01");
      old.exec("UPDATE refresh_tokens SET session_id='session1'");
    }
    old.close();
    const env = {
      ...process.env,
      NODE_ENV: "test",
      DATABASE_PATH: database,
      VIDEO_DIR: path.join(root, "videos"),
      POSTER_DIR: path.join(root, "posters"),
      SUBTITLE_DIR: path.join(root, "subtitles"),
      UPLOAD_DIR: path.join(root, "uploads"),
      JWT_ACCESS_SECRET: crypto.randomBytes(32).toString("hex"),
      JWT_PLAYBACK_SECRET: crypto.randomBytes(32).toString("hex"),
      REGISTRATION_ENABLED: "false",
    };
    try {
      for (let n = 0; n < 2; n++)
        execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            'import {db} from "./dist/src/db.js";db.close();',
          ],
          { env },
        );
      const next = new DatabaseSync(database);
      try {
        assert.deepEqual(next.prepare("PRAGMA foreign_key_check").all(), []);
        assert.equal(
          (
            next
              .prepare("SELECT media_id FROM uploads WHERE id='upload1'")
              .get() as any
          ).media_id,
          "movie1",
        );
        assert.equal(
          (
            next
              .prepare("SELECT received_bytes FROM uploads WHERE id='upload1'")
              .get() as any
          ).received_bytes,
          42,
        );
        assert.equal(
          (next.prepare("SELECT count(*) AS n FROM favorites").get() as any).n,
          1,
        );
        assert.equal(
          (
            next
              .prepare("SELECT media_id FROM media_subtitles WHERE id='sub1'")
              .get() as any
          ).media_id,
          "movie1",
        );
        assert.equal(
          (next.prepare("SELECT id FROM media_assets").get() as any).id,
          "movie1",
        );
        assert.equal(
          (
            next
              .prepare("SELECT password_hash FROM users WHERE id=?")
              .get("user1") as any
          ).password_hash,
          "existing-password-hash",
        );
        assert.equal(
          (
            next
              .prepare("SELECT title FROM movies WHERE id=?")
              .get("movie1") as any
          ).title,
          "Existente",
        );
        assert.equal(
          (
            next
              .prepare("SELECT position_seconds FROM playback_progress")
              .get() as any
          ).position_seconds,
          42,
        );
        assert.equal(
          (next.prepare("SELECT session_id FROM refresh_tokens").get() as any)
            .session_id,
          existingV1 ? "session1" : null,
        );
        assert.equal(
          (
            next
              .prepare("SELECT count(*) AS n FROM schema_migrations")
              .get() as any
          ).n,
          3,
        );
      } finally {
        next.close();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
