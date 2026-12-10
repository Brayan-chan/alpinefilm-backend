import { execFile } from "node:child_process";
import { promisify } from "node:util";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { db, transaction } from "./db.js";
import { config } from "./config.js";
import { ApiError, requireAdmin, requireAuth } from "./security.js";
import { busyMovies, hasPreparation } from "./uploads.js";
import { safeRemove } from "./media.js";
export const seriesRouter = Router();
const now = () => new Date().toISOString();
type Kind = "series" | "seasons" | "episodes";
const kinds: Kind[] = ["series", "seasons", "episodes"];
const missing = () =>
  new ApiError(404, "CONTENT_NOT_FOUND", "Contenido no disponible.");
export function seriesContent(kind: Kind, id: string, admin = false): any {
  z.string().uuid().parse(id);
  const row = db.prepare(`SELECT * FROM ${kind} WHERE id=?`).get(id);
  if (!row || (!admin && row.status !== "published")) throw missing();
  if (kind === "seasons") seriesContent("series", row.series_id, admin);
  if (kind === "episodes") seriesContent("seasons", row.season_id, admin);
  return row;
}
const map = (kind: Kind, row: any) => {
  const common = { id: row.id, title: row.title ?? "", status: row.status };
  if (kind === "series")
    return {
      ...common,
      description: row.description,
      year: row.year,
      genres: JSON.parse(row.genres_json),
      posterUrl: row.poster_path
        ? `/api/v1/series/${row.id}/poster?v=${encodeURIComponent(row.updated_at)}`
        : null,
    };
  if (kind === "seasons")
    return { ...common, seriesId: row.series_id, number: row.number };
  const media = db
    .prepare("SELECT * FROM media_assets WHERE id=?")
    .get(row.media_id);
  return {
    ...common,
    seasonId: row.season_id,
    number: row.number,
    description: row.description,
    durationSeconds: media.duration_seconds,
    posterUrl:
      row.poster_path || media.video_path
        ? `/api/v1/episodes/${row.id}/poster?v=${encodeURIComponent(row.poster_path ? row.updated_at : media.updated_at)}`
        : null,
    fileSize: media.file_size,
    videoReady: !!media.video_path,
  };
};
const seriesBody = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(5000).default(""),
  year: z.number().int().min(1888).max(2200).nullable().default(null),
  genres: z.array(z.string().trim().min(1).max(50)).max(20).default([]),
});
const seasonBody = z.object({
  number: z.number().int().min(0).max(10000),
  title: z.string().trim().max(200).default(""),
});
const episodeBody = z.object({
  number: z.number().int().min(1).max(10000),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(5000).default(""),
});
function unique(action: () => void) {
  try {
    action();
  } catch (e: any) {
    if (String(e.message).includes("UNIQUE constraint failed"))
      throw new ApiError(409, "DUPLICATE_NUMBER", "Ese número ya existe.");
    throw e;
  }
}
function children(kind: Kind, id: string): any[] {
  if (kind === "episodes") return [seriesContent(kind, id, true)];
  return db
    .prepare(
      kind === "seasons"
        ? "SELECT e.* FROM episodes e WHERE season_id=?"
        : "SELECT e.* FROM episodes e JOIN seasons s ON s.id=e.season_id WHERE s.series_id=?",
    )
    .all(id);
}
function assertIdle(episodes: any[]) {
  for (const e of episodes)
    if (
      busyMovies.has(e.media_id) ||
      hasPreparation(e.media_id) ||
      db
        .prepare(
          "SELECT 1 FROM uploads WHERE media_id=? AND status IN ('pending','finalizing')",
        )
        .get(e.media_id)
    )
      throw new ApiError(
        409,
        "UPLOAD_ACTIVE",
        "Termina o cancela las subidas de los capítulos antes de continuar.",
      );
}
// Durable file cleanup, committed together with the catalog deletion.
export function cleanSeriesFiles() {
  const roots = {
    video: config.videoDir,
    poster: config.posterDir,
    subtitle: config.subtitleDir,
    upload: config.uploadDir,
  };
  for (const file of db.prepare("SELECT * FROM file_deletions").all()) {
    try {
      safeRemove(file.path, roots[file.kind as keyof typeof roots]);
      db.prepare("DELETE FROM file_deletions WHERE id=?").run(file.id);
    } catch {
      /* Retry on startup/periodic cleanup; never lose the file reference. */
    }
  }
}
seriesRouter.use(requireAuth);
seriesRouter.get("/series", (req, res) => {
  const q = z
    .object({
      page: z.coerce.number().int().min(1).max(100000).default(1),
      limit: z.coerce.number().int().min(1).max(100).default(20),
      search: z.string().max(200).default(""),
      manage: z.enum(["true", "false"]).default("false"),
    })
    .parse(req.query);
  const where = `title LIKE ? ${req.user!.role === "admin" && q.manage === "true" ? "" : "AND status='published'"}`;
  const count = db
    .prepare(`SELECT count(*) AS n FROM series WHERE ${where}`)
    .get(`%${q.search}%`).n;
  const rows = db
    .prepare(
      `SELECT * FROM series WHERE ${where} ORDER BY created_at DESC,id LIMIT ? OFFSET ?`,
    )
    .all(`%${q.search}%`, q.limit, (q.page - 1) * q.limit);
  res.json({
    data: rows.map((r: any) => map("series", r)),
    meta: {
      page: q.page,
      limit: q.limit,
      total: count,
      totalPages: Math.ceil(count / q.limit),
    },
  });
});
seriesRouter.get("/series/:id", (req, res) =>
  res.json({
    data: map(
      "series",
      seriesContent(
        "series",
        String(req.params.id),
        req.user!.role === "admin",
      ),
    ),
  }),
);
for (const [parent, child, key] of [
  ["series", "seasons", "series_id"],
  ["seasons", "episodes", "season_id"],
] as const) {
  seriesRouter.get(`/${parent}/:id/${child}`, (req, res) => {
    const row = seriesContent(
      parent,
      String(req.params.id),
      req.user!.role === "admin",
    );
    const rows = db
      .prepare(
        `SELECT * FROM ${child} WHERE ${key}=? ${req.user!.role === "admin" ? "" : "AND status='published'"} ORDER BY number,id`,
      )
      .all(row.id);
    res.json({ data: rows.map((r: any) => map(child, r)) });
  });
}
seriesRouter.get("/episodes/:id", (req, res) =>
  res.json({
    data: map(
      "episodes",
      seriesContent(
        "episodes",
        String(req.params.id),
        req.user!.role === "admin",
      ),
    ),
  }),
);
seriesRouter.get("/series/:id/poster", (req, res) => {
  const row = seriesContent(
    "series",
    String(req.params.id),
    req.user!.role === "admin",
  );
  if (!row.poster_path) throw missing();
  res.set("Cache-Control", "private, no-store").sendFile(row.poster_path);
});
seriesRouter.get("/me/series-favorites", (req, res) =>
  res.json({
    data: db
      .prepare(
        "SELECT s.* FROM series s JOIN series_favorites f ON s.id=f.series_id WHERE f.user_id=? AND s.status='published' ORDER BY f.created_at DESC",
      )
      .all(req.user!.sub)
      .map((r: any) => map("series", r)),
  }),
);
seriesRouter.post("/series/:id/favorite", (req, res) => {
  const row = seriesContent("series", String(req.params.id));
  db.prepare("INSERT OR IGNORE INTO series_favorites VALUES(?,?,?)").run(
    req.user!.sub,
    row.id,
    now(),
  );
  res.status(201).json({ data: { favorite: true } });
});
seriesRouter.delete("/series/:id/favorite", (req, res) => {
  z.string().uuid().parse(req.params.id);
  db.prepare(
    "DELETE FROM series_favorites WHERE user_id=? AND series_id=?",
  ).run(req.user!.sub, req.params.id);
  res.status(204).end();
});
seriesRouter.use("/admin", requireAdmin);
seriesRouter.post("/admin/series", (req, res) => {
  const p = seriesBody.parse(req.body),
    id = crypto.randomUUID(),
    stamp = now();
  db.prepare(
    "INSERT INTO series(id,title,description,year,genres_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
  ).run(
    id,
    p.title,
    p.description,
    p.year,
    JSON.stringify(p.genres),
    stamp,
    stamp,
  );
  res
    .status(201)
    .json({ data: map("series", seriesContent("series", id, true)) });
});
seriesRouter.post("/admin/series/:id/seasons", (req, res) => {
  const parent = seriesContent("series", String(req.params.id), true),
    p = seasonBody.parse(req.body),
    id = crypto.randomUUID(),
    stamp = now();
  unique(() =>
    db
      .prepare(
        "INSERT INTO seasons(id,series_id,number,title,created_at,updated_at) VALUES(?,?,?,?,?,?)",
      )
      .run(id, parent.id, p.number, p.title, stamp, stamp),
  );
  res
    .status(201)
    .json({ data: map("seasons", seriesContent("seasons", id, true)) });
});
seriesRouter.post("/admin/seasons/:id/episodes", (req, res) => {
  const parent = seriesContent("seasons", String(req.params.id), true),
    p = episodeBody.parse(req.body),
    id = crypto.randomUUID(),
    media = crypto.randomUUID(),
    stamp = now();
  unique(() =>
    transaction(() => {
      db.prepare("INSERT INTO media_assets(id,updated_at) VALUES(?,?)").run(
        media,
        stamp,
      );
      db.prepare(
        "INSERT INTO episodes(id,season_id,media_id,number,title,description,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
      ).run(
        id,
        parent.id,
        media,
        p.number,
        p.title,
        p.description,
        stamp,
        stamp,
      );
    }),
  );
  res
    .status(201)
    .json({ data: map("episodes", seriesContent("episodes", id, true)) });
});
for (const kind of kinds) {
  seriesRouter.patch(`/admin/${kind}/:id`, (req, res) => {
    const row = seriesContent(kind, String(req.params.id), true);
    unique(() => {
      if (kind === "series") {
        const p = seriesBody.partial().parse(req.body);
        db.prepare(
          "UPDATE series SET title=?,description=?,year=?,genres_json=?,updated_at=? WHERE id=?",
        ).run(
          p.title ?? row.title,
          p.description ?? row.description,
          p.year === undefined ? row.year : p.year,
          p.genres === undefined ? row.genres_json : JSON.stringify(p.genres),
          now(),
          row.id,
        );
      } else if (kind === "seasons") {
        const p = seasonBody.partial().parse(req.body);
        db.prepare(
          "UPDATE seasons SET title=?,number=?,updated_at=? WHERE id=?",
        ).run(p.title ?? row.title, p.number ?? row.number, now(), row.id);
      } else {
        const p = episodeBody.partial().parse(req.body);
        db.prepare(
          "UPDATE episodes SET title=?,number=?,description=?,updated_at=? WHERE id=?",
        ).run(
          p.title ?? row.title,
          p.number ?? row.number,
          p.description ?? row.description,
          now(),
          row.id,
        );
      }
    });
    res.json({ data: map(kind, seriesContent(kind, row.id, true)) });
  });
  for (const action of ["publish", "unpublish"])
    seriesRouter.post(`/admin/${kind}/:id/${action}`, (req, res) => {
      const row = seriesContent(kind, String(req.params.id), true);
      if (action === "publish") {
        if (kind === "episodes") {
          assertIdle([row]);
          const media = db
            .prepare("SELECT * FROM media_assets WHERE id=?")
            .get(row.media_id);
          if (
            !media.video_path ||
            !media.duration_seconds ||
            !fs.existsSync(media.video_path)
          )
            throw new ApiError(
              409,
              "VIDEO_REQUIRED",
              "Primero sube y valida el video.",
            );
        } else {
          const ready =
            kind === "seasons"
              ? db
                  .prepare(
                    "SELECT 1 FROM episodes WHERE season_id=? AND status='published'",
                  )
                  .get(row.id)
              : db
                  .prepare(
                    "SELECT 1 FROM seasons s JOIN episodes e ON e.season_id=s.id WHERE s.series_id=? AND s.status='published' AND e.status='published'",
                  )
                  .get(row.id);
          if (!ready)
            throw new ApiError(
              409,
              "PUBLISHED_CHILD_REQUIRED",
              kind === "series"
                ? "Publica una temporada con capítulos primero."
                : "Publica al menos un capítulo primero.",
            );
        }
      }
      transaction(() => {
        db.prepare(`UPDATE ${kind} SET status=?,updated_at=? WHERE id=?`).run(
          action === "publish" ? "published" : "hidden",
          now(),
          row.id,
        );
        if (
          kind === "episodes" &&
          action === "publish" &&
          req.query.includeParents === "true"
        ) {
          db.prepare(
            "UPDATE seasons SET status='published',updated_at=? WHERE id=? AND status!='published'",
          ).run(now(), row.season_id);
          db.prepare(
            "UPDATE series SET status='published',updated_at=? WHERE id=(SELECT series_id FROM seasons WHERE id=?) AND status!='published'",
          ).run(now(), row.season_id);
        }
      });
      res.json({ data: map(kind, seriesContent(kind, row.id, true)) });
    });
  seriesRouter.delete(`/admin/${kind}/:id`, (req, res) => {
    const row = seriesContent(kind, String(req.params.id), true),
      episodes = children(kind, row.id);
    assertIdle(episodes);
    transaction(() => {
      const queue = (file: string | null, category: string) => {
        if (file)
          db.prepare("INSERT INTO file_deletions(path,kind) VALUES(?,?)").run(
            file,
            category,
          );
      };
      queue(row.poster_path, "poster");
      for (const e of episodes) {
        queue(e.poster_path, "poster");
        queue(
          db
            .prepare("SELECT video_path FROM media_assets WHERE id=?")
            .get(e.media_id).video_path,
          "video",
        );
        for (const s of db
          .prepare("SELECT path FROM media_subtitles WHERE media_id=?")
          .all(e.media_id))
          queue(s.path, "subtitle");
        for (const u of db
          .prepare("SELECT temporary_path FROM uploads WHERE media_id=?")
          .all(e.media_id))
          queue(u.temporary_path, "upload");
      }
      db.prepare(`DELETE FROM ${kind} WHERE id=?`).run(row.id);
    });
    cleanSeriesFiles();
    res.status(204).end();
  });
}
const frameJobs = new Map<string, Promise<void>>();
const runFrame = promisify(execFile);
seriesRouter.get("/episodes/:id/poster", async (req, res) => {
  const id = String(req.params.id);
  const admin = req.user!.role === "admin";
  let episode = seriesContent("episodes", id, admin);
  if (!episode.poster_path) {
    const media = db
      .prepare("SELECT video_path FROM media_assets WHERE id=?")
      .get(episode.media_id);
    if (!media?.video_path) throw missing();
    let job = frameJobs.get(id);
    if (!job) {
      const destination = path.join(
        config.posterDir,
        crypto.randomUUID() + ".jpg",
      );
      // Serialize frame extraction to keep thumbnail requests from saturating the NAS.
      const previous = [...frameJobs.values()].at(-1);
      if (frameJobs.size >= 8)
        throw new ApiError(503, "THUMBNAIL_BUSY", "Reintenta la miniatura.");
      job = (async () => {
        await previous?.catch(() => {});
        try {
          await runFrame(
            config.FFMPEG_PATH,
            [
              "-nostdin",
              "-v",
              "error",
              "-i",
              media.video_path,
              "-map",
              "0:V:0",
              "-frames:v",
              "1",
              "-vf",
              "scale=480:-2",
              "-q:v",
              "4",
              destination,
            ],
            { timeout: 15000 },
          );
          const result = db
            .prepare(
              "UPDATE episodes SET poster_path=? WHERE id=? AND poster_path IS NULL AND media_id IN (SELECT id FROM media_assets WHERE video_path=?)",
            )
            .run(destination, id, media.video_path);
          if (!result.changes) safeRemove(destination, config.posterDir);
        } catch {
          safeRemove(destination, config.posterDir);
          throw new ApiError(
            422,
            "THUMBNAIL_FAILED",
            "No se pudo generar la miniatura.",
          );
        }
      })().finally(() => frameJobs.delete(id));
      frameJobs.set(id, job);
    }
    await job;
    episode = seriesContent("episodes", id, admin);
  }
  if (!episode.poster_path) throw missing();
  res.set("Cache-Control", "private, no-store").sendFile(episode.poster_path);
});

const poster = multer({
  storage: multer.diskStorage({
    destination: config.posterDir,
    filename: (_req, _file, cb) => cb(null, crypto.randomUUID()),
  }),
  limits: { fileSize: config.MAX_POSTER_BYTES, files: 1 },
});
for (const kind of ["series", "episodes"] as const) {
  seriesRouter.post(
    `/admin/${kind}/:id/poster`,
    (req, _res, next) => {
      seriesContent(kind, String(req.params.id), true);
      next();
    },
    poster.single("poster"),
    (req, res) => {
      if (!req.file)
        throw new ApiError(400, "INVALID_POSTER", "Selecciona una imagen.");
      let dest = req.file.path;
      try {
        const row = seriesContent(kind, String(req.params.id), true),
          b = fs.readFileSync(dest);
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
        fs.renameSync(dest, dest + ext);
        dest += ext;
        transaction(() => {
          db.prepare(
            `UPDATE ${kind} SET poster_path=?,updated_at=? WHERE id=?`,
          ).run(dest, now(), row.id);
          if (row.poster_path)
            db.prepare(
              "INSERT INTO file_deletions(path,kind) VALUES(?,'poster')",
            ).run(row.poster_path);
        });
        cleanSeriesFiles();
        res
          .status(201)
          .json({ data: map(kind, seriesContent(kind, row.id, true)) });
      } catch (e) {
        safeRemove(dest, config.posterDir);
        throw e;
      }
    },
  );
}
