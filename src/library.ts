import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Router } from "express";
import jwt from "jsonwebtoken";
import multer from "multer";
import { z } from "zod";
import { db, transaction } from "./db.js";
import { config } from "./config.js";
import {
  ApiError,
  liveSession,
  playbackToken,
  requireAdmin,
  requireAuth,
} from "./security.js";
import { parseRange, safeRemove } from "./media.js";
import { busyMovies, hasPreparation } from "./uploads.js";
export const library = Router();
export const mapMovie = (m: any) => ({
  id: m.id,
  title: m.title,
  description: m.description,
  year: m.year,
  durationSeconds: m.duration_seconds,
  genres: JSON.parse(m.genres_json),
  contentRating: m.content_rating,
  status: m.status,
  fileSize: m.file_size,
  posterUrl: m.poster_path ? `/api/v1/movies/${m.id}/poster` : null,
  videoCodec: m.video_codec,
  audioCodec: m.audio_codec,
});
export function movie(id: string, admin = false) {
  const m = db.prepare("SELECT * FROM movies WHERE id=?").get(id);
  if (!m || (!admin && m.status !== "published"))
    throw new ApiError(404, "MOVIE_NOT_FOUND", "Película no encontrada.");
  return m;
}
const now = () => new Date().toISOString();
const body = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(5000).optional(),
  year: z.number().int().min(1888).max(2200).nullable().optional(),
  genres: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
  contentRating: z.string().max(20).nullable().optional(),
});
library.param("id", (_req, _res, next, value) => {
  try {
    z.string().uuid().parse(value);
    next();
  } catch (e) {
    next(e);
  }
});
library.get("/movies/:id/stream", async (req, res) => {
  try {
    const p = jwt.verify(
      String(req.query.token ?? ""),
      config.JWT_PLAYBACK_SECRET,
      { algorithms: ["HS256"] },
    ) as jwt.JwtPayload;
    if (
      p.scope !== "playback" ||
      p.movieId !== req.params.id ||
      !liveSession(p.sid, p.sub)
    )
      throw new Error();
  } catch {
    throw new ApiError(
      401,
      "PLAYBACK_TOKEN_INVALID",
      "Renueva el acceso a la película.",
    );
  }
  const m = movie(String(req.params.id));
  if (!m.video_path || !fs.existsSync(m.video_path))
    throw new ApiError(404, "VIDEO_NOT_FOUND", "Video no disponible.");
  const size = fs.statSync(m.video_path).size;
  res.set({
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "Content-Type": m.mime_type,
  });
  let range: { start: number; end: number } | undefined;
  if (req.headers.range) {
    const parsed = parseRange(req.headers.range, size);
    if (!parsed)
      return res.status(416).set("Content-Range", `bytes */${size}`).end();
    range = parsed;
    res
      .status(206)
      .set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
  }
  res.set("Content-Length", String(range ? range.end - range.start + 1 : size));
  if (req.method === "HEAD") return res.end();
  try {
    await pipeline(fs.createReadStream(m.video_path, range), res);
  } catch (e) {
    if (!res.destroyed) throw e;
  }
});
library.use(requireAuth);
library.get("/movies", (req, res) => {
  const q = z
    .object({
      page: z.coerce.number().int().positive().max(100000).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(20),
      search: z.string().max(200).default(""),
      genre: z.string().max(50).optional(),
      sort: z.enum(["recent", "title", "year"]).default("recent"),
      status: z
        .enum(["draft", "uploading", "published", "hidden", "error"])
        .optional(),
    })
    .parse(req.query);
  const clauses = [
    req.user!.role === "admin" ? "1=1" : "status='published'",
    "title LIKE ?",
  ];
  const args: any[] = [`%${q.search}%`];
  if (q.genre) {
    clauses.push("EXISTS (SELECT 1 FROM json_each(genres_json) WHERE value=?)");
    args.push(q.genre);
  }
  if (q.status && req.user!.role === "admin") {
    clauses.push("status=?");
    args.push(q.status);
  }
  const where = clauses.join(" AND "),
    sort = {
      recent: "created_at DESC,id",
      title: "title COLLATE NOCASE,id",
      year: "year DESC,id",
    }[q.sort],
    total = db
      .prepare(`SELECT count(*) AS n FROM movies WHERE ${where}`)
      .get(...args).n;
  const items = db
    .prepare(
      `SELECT * FROM movies WHERE ${where} ORDER BY ${sort} LIMIT ? OFFSET ?`,
    )
    .all(...args, q.limit, (q.page - 1) * q.limit);
  res.json({
    data: items.map(mapMovie),
    meta: {
      page: q.page,
      limit: q.limit,
      total,
      totalPages: Math.ceil(total / q.limit),
    },
  });
});
library.get("/genres", (req, res) =>
  res.json({
    data: db
      .prepare(
        `SELECT DISTINCT j.value AS genre FROM movies m,json_each(m.genres_json) j WHERE ${req.user!.role === "admin" ? "1=1" : "m.status='published'"} ORDER BY genre`,
      )
      .all()
      .map((r: any) => r.genre),
  }),
);
library.get("/movies/:id", (req, res) =>
  res.json({
    data: mapMovie(movie(String(req.params.id), req.user!.role === "admin")),
  }),
);
library.post("/movies/:id/playback-token", (req, res) => {
  const m = movie(String(req.params.id));
  if (!m.video_path)
    throw new ApiError(404, "VIDEO_NOT_FOUND", "Video no disponible.");
  const token = playbackToken(req.user!, m.id),
    p = jwt.decode(token) as jwt.JwtPayload;
  res.json({
    data: {
      streamUrl: `/api/v1/movies/${m.id}/stream?token=${token}`,
      expiresAt: new Date(p.exp! * 1000).toISOString(),
    },
  });
});
library.get("/movies/:id/poster", (req, res) => {
  const m = movie(String(req.params.id), req.user!.role === "admin");
  if (!m.poster_path)
    throw new ApiError(404, "POSTER_NOT_FOUND", "Sin portada.");
  res.set("Cache-Control", "private, no-store").sendFile(m.poster_path);
});
library.get("/movies/:id/subtitles", (req, res) => {
  movie(String(req.params.id), req.user!.role === "admin");
  res.json({
    data: db
      .prepare(
        "SELECT id,language,label,format FROM subtitles WHERE movie_id=?",
      )
      .all(req.params.id)
      .map((s: any) => ({
        ...s,
        url: `/api/v1/movies/${req.params.id}/subtitles/${s.id}`,
      })),
  });
});
library.get("/movies/:id/subtitles/:subtitleId", (req, res) => {
  movie(String(req.params.id), req.user!.role === "admin");
  z.string().uuid().parse(req.params.subtitleId);
  const s = db
    .prepare("SELECT * FROM subtitles WHERE movie_id=? AND id=?")
    .get(req.params.id, req.params.subtitleId);
  if (!s)
    throw new ApiError(404, "SUBTITLE_NOT_FOUND", "Subtítulo no encontrado.");
  res
    .set({
      "Content-Type": "text/vtt; charset=utf-8",
      "Cache-Control": "private, no-store",
    })
    .sendFile(s.path);
});
library.put("/movies/:id/progress", (req, res) => {
  const m = movie(String(req.params.id));
  const p = z
      .object({
        positionSeconds: z.number().finite().min(0),
        durationSeconds: z.number().finite().positive().optional(),
        completed: z.boolean().default(false),
      })
      .parse(req.body),
    duration = m.duration_seconds ?? p.durationSeconds;
  if (!duration)
    throw new ApiError(400, "DURATION_REQUIRED", "Falta duración.");
  const position = Math.min(p.positionSeconds, duration);
  db.prepare(
    "INSERT INTO playback_progress VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,movie_id) DO UPDATE SET position_seconds=excluded.position_seconds,duration_seconds=excluded.duration_seconds,completed=excluded.completed,updated_at=excluded.updated_at",
  ).run(req.user!.sub, m.id, position, duration, Number(p.completed), now());
  res.json({
    data: {
      movieId: m.id,
      positionSeconds: position,
      durationSeconds: duration,
      completed: p.completed,
    },
  });
});
library.delete("/movies/:id/progress", (req, res) => {
  db.prepare(
    "DELETE FROM playback_progress WHERE user_id=? AND movie_id=?",
  ).run(req.user!.sub, req.params.id);
  res.status(204).end();
});
library.get("/me/progress", (req, res) =>
  res.json({
    data: db
      .prepare(
        "SELECT p.*,m.* FROM playback_progress p JOIN movies m ON m.id=p.movie_id WHERE p.user_id=? AND m.status='published' ORDER BY p.updated_at DESC",
      )
      .all(req.user!.sub)
      .map((p: any) => ({
        movieId: p.movie_id,
        positionSeconds: p.position_seconds,
        durationSeconds: p.duration_seconds,
        completed: !!p.completed,
        movie: mapMovie(p),
      })),
  }),
);
library.post("/movies/:id/favorite", (req, res) => {
  movie(String(req.params.id));
  db.prepare("INSERT OR IGNORE INTO favorites VALUES(?,?,?)").run(
    req.user!.sub,
    req.params.id,
    now(),
  );
  res.status(201).json({ data: { movieId: req.params.id, favorite: true } });
});
library.delete("/movies/:id/favorite", (req, res) => {
  db.prepare("DELETE FROM favorites WHERE user_id=? AND movie_id=?").run(
    req.user!.sub,
    req.params.id,
  );
  res.status(204).end();
});
library.get("/me/favorites", (req, res) =>
  res.json({
    data: db
      .prepare(
        "SELECT m.* FROM favorites f JOIN movies m ON m.id=f.movie_id WHERE f.user_id=? AND m.status='published' ORDER BY f.created_at DESC",
      )
      .all(req.user!.sub)
      .map(mapMovie),
  }),
);
library.use("/admin", requireAdmin);
library.post("/admin/movies", (req, res) => {
  const p = body.parse(req.body),
    id = crypto.randomUUID(),
    stamp = now();
  db.prepare(
    "INSERT INTO movies(id,title,description,year,genres_json,content_rating,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
  ).run(
    id,
    p.title,
    p.description ?? "",
    p.year ?? null,
    JSON.stringify(p.genres ?? []),
    p.contentRating ?? null,
    "draft",
    stamp,
    stamp,
  );
  res.status(201).json({ data: mapMovie(movie(id, true)) });
});
library.patch("/admin/movies/:id", (req, res) => {
  const p = body.partial().parse(req.body),
    m = movie(String(req.params.id), true);
  db.prepare(
    "UPDATE movies SET title=?,description=?,year=?,genres_json=?,content_rating=?,updated_at=? WHERE id=?",
  ).run(
    p.title ?? m.title,
    p.description ?? m.description,
    p.year === undefined ? m.year : p.year,
    p.genres === undefined ? m.genres_json : JSON.stringify(p.genres),
    p.contentRating === undefined ? m.content_rating : p.contentRating,
    now(),
    m.id,
  );
  res.json({ data: mapMovie(movie(m.id, true)) });
});
for (const action of ["publish", "unpublish"])
  library.post(`/admin/movies/:id/${action}`, (req, res) => {
    const m = movie(String(req.params.id), true);
    if (
      busyMovies.has(m.id) ||
      db
        .prepare(
          "SELECT id FROM uploads WHERE movie_id=? AND status IN ('pending','finalizing')",
        )
        .get(m.id)
    )
      throw new ApiError(409, "UPLOAD_ACTIVE", "Termina o cancela la subida.");
    if (
      action === "publish" &&
      (!m.video_path || !fs.existsSync(m.video_path) || !m.duration_seconds)
    )
      throw new ApiError(409, "VIDEO_REQUIRED", "Necesitas un video validado.");
    db.prepare("UPDATE movies SET status=?,updated_at=? WHERE id=?").run(
      action === "publish" ? "published" : "hidden",
      now(),
      m.id,
    );
    res.json({ data: mapMovie(movie(m.id, true)) });
  });
library.delete("/admin/movies/:id", (req, res) => {
  const m = movie(String(req.params.id), true);
  if (busyMovies.has(m.id) || hasPreparation(m.id))
    throw new ApiError(
      409,
      "UPLOAD_BUSY",
      "La película está procesando una subida.",
    );
  for (const u of db
    .prepare("SELECT temporary_path FROM uploads WHERE movie_id=?")
    .all(m.id))
    safeRemove(u.temporary_path, config.uploadDir);
  for (const s of db
    .prepare("SELECT path FROM subtitles WHERE movie_id=?")
    .all(m.id))
    safeRemove(s.path, config.subtitleDir);
  safeRemove(m.video_path, config.videoDir);
  safeRemove(m.poster_path, config.posterDir);
  db.prepare("DELETE FROM movies WHERE id=?").run(m.id);
  res.status(204).end();
});
const disk = (dir: string) =>
  multer.diskStorage({
    destination: dir,
    filename: (_r, _f, cb) => cb(null, crypto.randomUUID()),
  });
const poster = multer({
  storage: disk(config.posterDir),
  limits: { fileSize: config.MAX_POSTER_BYTES, files: 1 },
});
library.post(
  "/admin/movies/:id/poster",
  (req, _res, next) => {
    movie(String(req.params.id), true);
    next();
  },
  poster.single("poster"),
  (req, res) => {
    if (!req.file)
      throw new ApiError(400, "INVALID_POSTER", "Selecciona una imagen.");
    let dest = req.file.path;
    try {
      const b = fs.readFileSync(dest);
      const ext = b.subarray(0, 3).equals(Buffer.from([255, 216, 255]))
        ? ".jpg"
        : b
              .subarray(0, 8)
              .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          ? ".png"
          : b.toString("ascii", 0, 4) === "RIFF" &&
              b.toString("ascii", 8, 12) === "WEBP"
            ? ".webp"
            : null;
      if (!ext)
        throw new ApiError(422, "INVALID_POSTER", "Usa JPEG, PNG o WebP.");
      const m = movie(String(req.params.id), true);
      fs.renameSync(dest, dest + ext);
      dest += ext;
      db.prepare("UPDATE movies SET poster_path=?,updated_at=? WHERE id=?").run(
        dest,
        now(),
        m.id,
      );
      safeRemove(m.poster_path, config.posterDir);
      res.status(201).json({ data: mapMovie(movie(m.id, true)) });
    } catch (e) {
      safeRemove(dest, config.posterDir);
      throw e;
    }
  },
);
const subtitle = multer({
  storage: disk(config.subtitleDir),
  limits: { fileSize: config.MAX_SUBTITLE_BYTES, files: 1 },
});
library.post(
  "/admin/movies/:id/subtitles",
  (req, _res, next) => {
    movie(String(req.params.id), true);
    next();
  },
  subtitle.single("subtitle"),
  (req, res) => {
    if (!req.file)
      throw new ApiError(400, "INVALID_SUBTITLE", "Selecciona un archivo VTT.");
    try {
      const p = z
          .object({
            language: z.string().regex(/^[a-zA-Z-]{2,20}$/),
            label: z.string().trim().min(1).max(100),
          })
          .parse(req.body),
        text = fs.readFileSync(req.file.path, "utf8").replace(/^\uFEFF/, "");
      if (!/^WEBVTT(?:[ \t].*)?(?:\r?\n|$)/.test(text) || text.includes("\0"))
        throw new ApiError(422, "INVALID_SUBTITLE", "Usa subtítulos WebVTT.");
      const id = crypto.randomUUID();
      db.prepare("INSERT INTO subtitles VALUES(?,?,?,?,?,?,?)").run(
        id,
        req.params.id,
        p.language,
        p.label,
        req.file.path,
        "vtt",
        now(),
      );
      res.status(201).json({ data: { id, ...p, format: "vtt" } });
    } catch (e) {
      safeRemove(req.file.path, config.subtitleDir);
      throw e;
    }
  },
);
