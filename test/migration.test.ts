import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import test from "node:test";
test("migra la estructura real de la Lenovo conservando usuarios, películas y progreso", () => {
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
        null,
      );
      assert.equal(
        (
          next
            .prepare("SELECT count(*) AS n FROM schema_migrations")
            .get() as any
        ).n,
        1,
      );
    } finally {
      next.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
