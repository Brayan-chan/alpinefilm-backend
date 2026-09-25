import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Router } from "express";
import { z } from "zod";
import { config } from "./config.js";
import { db, transaction } from "./db.js";
import { ApiError, requireAdmin, requireAuth } from "./security.js";
import {
  ensureSpace,
  probe,
  safeRemove,
  remuxTransportStream,
} from "./media.js";
export const uploads = Router();
export const busyMovies = new Set<string>();
const now = () => new Date().toISOString();
const map = (u: any) => ({
  uploadId: u.id,
  movieId: u.movie_id,
  fileName: u.file_name,
  fileSize: u.expected_size,
  offset: u.received_bytes,
  status: u.status,
  expiresAt: u.expires_at,
  chunkSize: config.UPLOAD_CHUNK_BYTES,
});
const get = (id: string) => {
  const u = db.prepare("SELECT * FROM uploads WHERE id=?").get(id);
  if (!u) throw new ApiError(404, "UPLOAD_NOT_FOUND", "Subida no encontrada.");
  return u;
};
function pending(id: string) {
  const u = get(id);
  if (u.status !== "pending")
    throw new ApiError(
      409,
      "UPLOAD_NOT_PENDING",
      "La subida ya no está pendiente.",
    );
  if (u.expires_at <= now())
    throw new ApiError(410, "UPLOAD_EXPIRED", "La subida caducó.");
  return u;
}
function restoreMovie(id: string) {
  db.prepare(
    "UPDATE movies SET status=CASE WHEN video_path IS NULL THEN 'draft' ELSE 'hidden' END,updated_at=? WHERE id=?",
  ).run(now(), id);
}
// Called on startup before accepting traffic, then periodically. Finalizing rows
// retain enough information to recover a crash between rename and database commit.
export function recoverUploads() {
  for (const u of db
    .prepare("SELECT * FROM uploads WHERE status='finalizing'")
    .all()) {
    const dest = path.join(config.videoDir, `${u.movie_id}-${u.id}.mp4`);
    safeRemove(dest + ".preparing.mp4", config.videoDir);
    if (fs.existsSync(dest)) {
      if (!fs.existsSync(u.temporary_path))
        fs.renameSync(dest, u.temporary_path);
      else safeRemove(dest, config.videoDir); // Remux kept the original intact.
    }
    db.prepare("UPDATE uploads SET status='pending' WHERE id=?").run(u.id);
  }
  // A crash after DB commit may leave the original transport stream behind.
  for (const u of db
    .prepare("SELECT temporary_path FROM uploads WHERE status='completed'")
    .all())
    safeRemove(u.temporary_path, config.uploadDir);
  cleanupUploads();
}
export function cleanupUploads() {
  for (const u of db
    .prepare("SELECT * FROM uploads WHERE status='pending' AND expires_at<=?")
    .all(now())) {
    if (busyMovies.has(u.movie_id)) continue;
    safeRemove(u.temporary_path, config.uploadDir);
    transaction(() => {
      db.prepare(
        "UPDATE uploads SET status='expired',updated_at=? WHERE id=?",
      ).run(now(), u.id);
      restoreMovie(u.movie_id);
    });
  }
}
uploads.use(requireAuth, requireAdmin);
uploads.param("id", (_req, _res, next, value) => {
  try {
    z.string().uuid().parse(value);
    next();
  } catch (e) {
    next(e);
  }
});
uploads.get("/", (_req, res) => {
  cleanupUploads();
  res.json({
    data: db
      .prepare(
        "SELECT * FROM uploads WHERE status IN ('pending','finalizing') ORDER BY created_at DESC",
      )
      .all()
      .map(map),
  });
});
uploads.post("/", (req, res) => {
  const p = z
    .object({
      movieId: z.string().uuid(),
      fileName: z
        .string()
        .min(1)
        .max(255)
        .refine((n) => path.extname(n).toLowerCase() === ".mp4", "Usa MP4"),
      fileSize: z.number().int().positive().max(config.MAX_VIDEO_BYTES),
      mimeType: z.literal("video/mp4"),
      sha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/i)
        .transform((s) => s.toLowerCase())
        .optional(),
    })
    .parse(req.body);
  cleanupUploads();
  const m = db.prepare("SELECT * FROM movies WHERE id=?").get(p.movieId);
  if (!m) throw new ApiError(404, "MOVIE_NOT_FOUND", "Película no encontrada.");
  if (
    busyMovies.has(p.movieId) ||
    db
      .prepare(
        "SELECT id FROM uploads WHERE movie_id=? AND status IN ('pending','finalizing')",
      )
      .get(p.movieId)
  )
    throw new ApiError(
      409,
      "UPLOAD_ACTIVE",
      "Ya existe una subida para esta película.",
    );
  const reserved = db
    .prepare(
      "SELECT COALESCE(SUM(expected_size-received_bytes),0) AS bytes FROM uploads WHERE status='pending'",
    )
    .get().bytes;
  ensureSpace(p.fileSize + reserved);
  const id = crypto.randomUUID(),
    temporary = path.join(config.uploadDir, `${id}.part`),
    stamp = now();
  fs.closeSync(fs.openSync(temporary, "wx", 0o600));
  try {
    transaction(() => {
      db.prepare("INSERT INTO uploads VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(
        id,
        p.movieId,
        path.basename(p.fileName),
        temporary,
        p.fileSize,
        0,
        p.mimeType,
        p.sha256 ?? null,
        "pending",
        new Date(Date.now() + 48 * 3600_000).toISOString(),
        stamp,
        stamp,
      );
      db.prepare(
        "UPDATE movies SET status='uploading',updated_at=? WHERE id=?",
      ).run(stamp, p.movieId);
    });
  } catch (e) {
    safeRemove(temporary, config.uploadDir);
    throw e;
  }
  res.status(201).json({ data: map(get(id)) });
});
uploads.head("/:id", (req, res) => {
  const u = pending(String(req.params.id));
  res
    .set({
      "Upload-Offset": String(u.received_bytes),
      "Upload-Length": String(u.expected_size),
      "Upload-Expires": u.expires_at,
    })
    .status(204)
    .end();
});
uploads.get("/:id", (req, res) =>
  res.json({ data: map(get(String(req.params.id))) }),
);
uploads.patch("/:id", async (req, res) => {
  const u = pending(String(req.params.id));
  if (busyMovies.has(u.movie_id))
    throw new ApiError(409, "UPLOAD_BUSY", "Hay una operación en curso.");
  const offset = Number(req.header("Upload-Offset")),
    length = Number(req.header("Content-Length"));
  if (
    !["application/octet-stream", "application/offset+octet-stream"].includes(
      req.header("Content-Type") ?? "",
    )
  )
    throw new ApiError(415, "INVALID_CONTENT_TYPE", "Envía bytes del archivo.");
  if (!Number.isSafeInteger(offset) || offset !== u.received_bytes)
    throw new ApiError(409, "INVALID_UPLOAD_OFFSET", "Offset incorrecto.", {
      expected: u.received_bytes,
    });
  if (
    !Number.isSafeInteger(length) ||
    length < 1 ||
    length > config.UPLOAD_CHUNK_BYTES ||
    offset + length > u.expected_size
  )
    throw new ApiError(413, "INVALID_CHUNK_SIZE", "Fragmento inválido.");
  ensureSpace(length);
  busyMovies.add(u.movie_id);
  let received = 0;
  try {
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        callback(
          received > length ? new Error("Demasiados bytes") : null,
          chunk,
        );
      },
    });
    await pipeline(
      req,
      meter,
      fs.createWriteStream(u.temporary_path, {
        flags: "r+",
        start: offset,
        flush: true,
      }),
    );
    if (received !== length) throw new Error("Fragmento incompleto");
    db.prepare(
      "UPDATE uploads SET received_bytes=?,updated_at=? WHERE id=?",
    ).run(offset + received, now(), u.id);
    res
      .set("Upload-Offset", String(offset + received))
      .status(204)
      .end();
  } catch (e) {
    fs.truncateSync(u.temporary_path, offset);
    throw e;
  } finally {
    busyMovies.delete(u.movie_id);
  }
});
uploads.post("/:id/complete", async (req, res) => {
  const u = pending(String(req.params.id));
  if (busyMovies.has(u.movie_id))
    throw new ApiError(409, "UPLOAD_BUSY", "Hay una operación en curso.");
  if (
    u.received_bytes !== u.expected_size ||
    fs.statSync(u.temporary_path).size !== u.expected_size
  )
    throw new ApiError(409, "UPLOAD_INCOMPLETE", "Faltan fragmentos.");
  busyMovies.add(u.movie_id);
  const dest = path.join(config.videoDir, `${u.movie_id}-${u.id}.mp4`);
  const prepared = dest + ".preparing.mp4";
  let moved = false,
    remuxed = false,
    committed = false;
  try {
    if (u.sha256_expected) {
      const hash = crypto.createHash("sha256");
      await pipeline(fs.createReadStream(u.temporary_path), hash);
      if (hash.digest("hex") !== u.sha256_expected.toLowerCase())
        throw new ApiError(422, "CHECKSUM_MISMATCH", "SHA-256 incorrecto.");
    }
    let info = await probe(u.temporary_path, true);
    const old = db
      .prepare("SELECT video_path FROM movies WHERE id=?")
      .get(u.movie_id).video_path;
    db.prepare("UPDATE uploads SET status='finalizing' WHERE id=?").run(u.id);
    if (info.transportStream) {
      const originalDuration = info.duration;
      info = await remuxTransportStream(u.temporary_path, prepared);
      if (
        Math.abs(info.duration - originalDuration) >
        Math.max(2, originalDuration * 0.01)
      )
        throw new ApiError(
          422,
          "VIDEO_PREPARATION_FAILED",
          "La duración cambió al preparar el video. Se conserva la subida original.",
        );
      fs.renameSync(prepared, dest);
      remuxed = true;
    } else fs.renameSync(u.temporary_path, dest);
    moved = true;
    const finalSize = fs.statSync(dest).size;
    transaction(() => {
      db.prepare(
        "UPDATE uploads SET status='completed',updated_at=? WHERE id=?",
      ).run(now(), u.id);
      db.prepare(
        "UPDATE movies SET video_path=?,mime_type='video/mp4',file_size=?,duration_seconds=?,video_codec=?,audio_codec=?,width=?,height=?,status='hidden',updated_at=? WHERE id=?",
      ).run(
        dest,
        finalSize,
        info.duration,
        info.videoCodec,
        info.audioCodec,
        info.width,
        info.height,
        now(),
        u.movie_id,
      );
    });
    committed = true;
    try {
      if (remuxed) safeRemove(u.temporary_path, config.uploadDir);
      safeRemove(old, config.videoDir);
    } catch {
      console.error("No se pudo limpiar la versión anterior de", u.movie_id);
    }
    res.json({
      data: {
        movieId: u.movie_id,
        fileSize: finalSize,
        status: "hidden",
        durationSeconds: info.duration,
      },
    });
  } catch (e) {
    if (!committed) {
      safeRemove(prepared, config.videoDir);
      if (moved) {
        if (remuxed) safeRemove(dest, config.videoDir);
        else fs.renameSync(dest, u.temporary_path);
      }
      db.prepare("UPDATE uploads SET status='pending' WHERE id=?").run(u.id);
    }
    throw e;
  } finally {
    busyMovies.delete(u.movie_id);
  }
});
uploads.delete("/:id", (req, res) => {
  const u = get(String(req.params.id));
  if (busyMovies.has(u.movie_id))
    throw new ApiError(409, "UPLOAD_BUSY", "Hay una operación en curso.");
  if (u.status === "completed")
    throw new ApiError(
      409,
      "UPLOAD_COMPLETED",
      "El archivo ya pertenece a la película.",
    );
  safeRemove(u.temporary_path, config.uploadDir);
  transaction(() => {
    db.prepare(
      "UPDATE uploads SET status='cancelled',updated_at=? WHERE id=?",
    ).run(now(), u.id);
    if (
      !db
        .prepare(
          "SELECT id FROM uploads WHERE movie_id=? AND status IN ('pending','finalizing')",
        )
        .get(u.movie_id)
    )
      restoreMovie(u.movie_id);
  });
  res.status(204).end();
});
