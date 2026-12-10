import { videoTarget, setVideoStatus, saveVideo } from "./video-assets.js";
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
  ...(u.movie_id ? { movieId: u.movie_id } : { episodeId: u.episode_id }),
  mediaId: u.media_id,
  fileName: u.file_name,
  fileSize: u.expected_size,
  offset: u.received_bytes,
  status: u.status,
  expiresAt: u.expires_at,
  chunkSize: config.UPLOAD_CHUNK_BYTES,
  preparation: db.prepare("SELECT status,error_code AS errorCode,error_message AS errorMessage FROM preparation_jobs WHERE upload_id=?").get(u.id) ?? null,
});
const get = (id: string) => {
  const u = db.prepare("SELECT * FROM uploads WHERE id=?").get(id);
  if (!u) throw new ApiError(404, "UPLOAD_NOT_FOUND", "Subida no encontrada.");
  return u;
};
function pending(id: string, preparing = false) {
  const u = get(id);
  if (!preparing && hasPreparation(u.media_id)) throw new ApiError(409,"UPLOAD_BUSY","El video está en la cola de preparación.");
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
const restoreVideo = setVideoStatus;
// Called on startup before accepting traffic, then periodically. Finalizing rows
// retain enough information to recover a crash between rename and database commit.
export function recoverUploads() {
  for (const u of db
    .prepare("SELECT * FROM uploads WHERE status='finalizing'")
    .all()) {
    const dest = path.join(config.videoDir, `${u.media_id}-${u.id}.mp4`);
    safeRemove(dest + ".preparing.mp4", config.videoDir);
    if (fs.existsSync(dest)) {
      if (!fs.existsSync(u.temporary_path))
        fs.renameSync(dest, u.temporary_path);
      else safeRemove(dest, config.videoDir); // Remux kept the original intact.
    }
    db.prepare("UPDATE uploads SET status='pending' WHERE id=?").run(u.id);
    setVideoStatus(u.media_id,"uploading");
  }
  // A crash after DB commit may leave the original transport stream behind.
  for (const u of db
    .prepare("SELECT temporary_path FROM uploads WHERE status='completed'")
    .all())
    safeRemove(u.temporary_path, config.uploadDir);
  db.exec(`UPDATE preparation_jobs SET status='completed' WHERE upload_id IN (SELECT id FROM uploads WHERE status='completed');
    UPDATE preparation_jobs SET status='queued' WHERE status='running';`);
  cleanupUploads();
}
export function cleanupUploads() {
  for (const u of db
    .prepare("SELECT * FROM uploads WHERE status='pending' AND expires_at<=?")
    .all(now())) {
    if (busyMovies.has(u.media_id) || hasPreparation(u.media_id)) continue;
    safeRemove(u.temporary_path, config.uploadDir);
    transaction(() => {
      db.prepare(
        "UPDATE uploads SET status='expired',updated_at=? WHERE id=?",
      ).run(now(), u.id);
      restoreVideo(u.media_id);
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
      movieId: z.string().uuid().optional(),
      episodeId: z.string().uuid().optional(),
      fileName: z
        .string()
        .min(1)
        .max(255)
        .refine((n) => [".mp4", ".mkv", ".ts", ".mts", ".m2ts"].includes(path.extname(n).toLowerCase()), "Usa MP4, MKV o MPEG-TS"),
      fileSize: z.number().int().positive().max(config.MAX_VIDEO_BYTES),
      mimeType: z.enum(["video/mp4", "video/x-matroska", "video/matroska", "video/mp2t", "application/octet-stream"]).default("application/octet-stream"),
      sha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/i)
        .transform((s) => s.toLowerCase())
        .optional(),
    })
    .refine((p) => Boolean(p.movieId) !== Boolean(p.episodeId), "Indica película o capítulo, no ambos")
    .parse(req.body);
  cleanupUploads();
  const target = videoTarget(p);
  if (
    busyMovies.has(target.mediaId) ||
    db
      .prepare(
        "SELECT id FROM uploads WHERE media_id=? AND status IN ('pending','finalizing')",
      )
      .get(target.mediaId)
  )
    throw new ApiError(
      409,
      "UPLOAD_ACTIVE",
      "Ya existe una subida para este video.",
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
      db.prepare("INSERT INTO uploads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
        id,
        target.movieId,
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
        target.mediaId,
        target.episodeId,
      );
      setVideoStatus(target.mediaId, "uploading");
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
  if (busyMovies.has(u.media_id))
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
  busyMovies.add(u.media_id);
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
    busyMovies.delete(u.media_id);
  }
});
export async function completeUpload(id: string) {
  const u = pending(id, true);
  if (busyMovies.has(u.media_id))
    throw new ApiError(409, "UPLOAD_BUSY", "Hay una operación en curso.");
  if (
    u.received_bytes !== u.expected_size ||
    fs.statSync(u.temporary_path).size !== u.expected_size
  )
    throw new ApiError(409, "UPLOAD_INCOMPLETE", "Faltan fragmentos.");
  busyMovies.add(u.media_id);
  const dest = path.join(config.videoDir, `${u.media_id}-${u.id}.mp4`);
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
      .prepare("SELECT video_path FROM media_assets WHERE id=?")
      .get(u.media_id).video_path;
    db.prepare("UPDATE uploads SET status='finalizing' WHERE id=?").run(u.id);
    // Keep the legacy movie status understood by installed APKs. Job state exposes preparation.
    setVideoStatus(u.media_id, "uploading");
    if (info.needsRemux) {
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
      saveVideo(u.media_id, dest, finalSize, info);
    });
    committed = true;
    try {
      if (remuxed) safeRemove(u.temporary_path, config.uploadDir);
      safeRemove(old, config.videoDir);
    } catch {
      console.error("No se pudo limpiar la versión anterior de", u.media_id);
    }
    return {
        ...(u.movie_id ? { movieId: u.movie_id } : { episodeId: u.episode_id }),
  mediaId: u.media_id,
        fileSize: finalSize,
        status: "hidden",
        durationSeconds: info.duration,
      };
  } catch (e) {
    if (!committed) {
      safeRemove(prepared, config.videoDir);
      if (moved) {
        if (remuxed) safeRemove(dest, config.videoDir);
        else fs.renameSync(dest, u.temporary_path);
      }
      db.prepare("UPDATE uploads SET status='pending' WHERE id=?").run(u.id);
      setVideoStatus(u.media_id, "uploading");
    }
    throw e;
  } finally {
    busyMovies.delete(u.media_id);
  }
}

export function hasPreparation(mediaId: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM preparation_jobs j JOIN uploads u ON u.id=j.upload_id
    WHERE u.media_id=? AND j.status IN ('queued','running')`).get(mediaId));
}
let draining = false;
export async function drainPreparations() {
  if (draining) return;
  draining = true;
  try {
    while (true) {
      const job = db.prepare("SELECT upload_id FROM preparation_jobs WHERE status='queued' ORDER BY updated_at,upload_id LIMIT 1").get();
      if (!job) break;
      db.prepare("UPDATE preparation_jobs SET status='running',updated_at=? WHERE upload_id=?").run(now(),job.upload_id);
      try {
        await completeUpload(job.upload_id);
        db.prepare("UPDATE preparation_jobs SET status='completed',error_code=NULL,error_message=NULL,updated_at=? WHERE upload_id=?").run(now(),job.upload_id);
      } catch (error) {
        const e = error instanceof ApiError ? error : new ApiError(500,'PREPARATION_FAILED','No se pudo preparar el video. La subida se conserva.');
        db.prepare("UPDATE preparation_jobs SET status='failed',error_code=?,error_message=?,updated_at=? WHERE upload_id=?").run(e.code,e.message,now(),job.upload_id);
      }
    }
  } finally { draining = false; }
}
uploads.post("/:id/complete", async (req, res) => {
  const id = String(req.params.id);
  const u = get(id);
  if (req.query.async === 'true') {
    if (hasPreparation(u.media_id)) return res.status(202).json({data:map(u)});
    pending(id);
    if (busyMovies.has(u.media_id)) throw new ApiError(409,'UPLOAD_BUSY','Hay una operación en curso.');
    if (u.received_bytes !== u.expected_size || fs.statSync(u.temporary_path).size !== u.expected_size)
      throw new ApiError(409,'UPLOAD_INCOMPLETE','Faltan fragmentos.');
    db.prepare(`INSERT INTO preparation_jobs VALUES(?,'queued',NULL,NULL,?)
      ON CONFLICT(upload_id) DO UPDATE SET status='queued',error_code=NULL,error_message=NULL,updated_at=excluded.updated_at`).run(id,now());
    res.status(202).json({data:map(u)});
    void drainPreparations().catch(() => console.error('Falló la cola de preparación'));
    return;
  }
  pending(id);
  res.json({ data: await completeUpload(id) });
});
uploads.delete("/:id", (req, res) => {
  const u = get(String(req.params.id));
  if (busyMovies.has(u.media_id))
    throw new ApiError(409, "UPLOAD_BUSY", "Hay una operación en curso.");
  if (u.status === "completed")
    throw new ApiError(
      409,
      "UPLOAD_COMPLETED",
      "El archivo ya pertenece al contenido.",
    );
  safeRemove(u.temporary_path, config.uploadDir);
  transaction(() => {
    db.prepare("DELETE FROM preparation_jobs WHERE upload_id=?").run(u.id);
    db.prepare(
      "UPDATE uploads SET status='cancelled',updated_at=? WHERE id=?",
    ).run(now(), u.id);
    if (
      !db
        .prepare(
          "SELECT id FROM uploads WHERE media_id=? AND status IN ('pending','finalizing')",
        )
        .get(u.media_id)
    )
      restoreVideo(u.media_id);
  });
  res.status(204).end();
});
