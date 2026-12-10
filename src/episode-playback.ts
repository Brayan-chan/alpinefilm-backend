import fs from "node:fs";
import { pipeline } from "node:stream/promises";
import { Router } from "express";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { db } from "./db.js";
import { config } from "./config.js";
import {
  ApiError,
  liveSession,
  requireAuth,
  type AuthUser,
} from "./security.js";
import { seriesContent } from "./series.js";
import { parseRange } from "./media.js";
export const episodePlayback = Router();
function media(id: string) {
  const episode = seriesContent("episodes", id);
  const asset = db
    .prepare("SELECT * FROM media_assets WHERE id=?")
    .get(episode.media_id);
  if (!asset?.video_path || !fs.existsSync(asset.video_path))
    throw new ApiError(404, "VIDEO_NOT_FOUND", "Video no disponible.");
  return { episode, asset };
}
function progress(user: AuthUser, id: string, duration: number) {
  const p = db
    .prepare("SELECT * FROM episode_progress WHERE user_id=? AND episode_id=?")
    .get(user.sub, id);
  return {
    episodeId: id,
    positionSeconds: p?.position_seconds ?? 0,
    durationSeconds: duration,
    completed: !!p?.completed,
  };
}
// Signed URLs are usable by the native relay without an Authorization header.
episodePlayback.get("/episodes/:id/stream", async (req, res) => {
  try {
    const p = jwt.verify(
      String(req.query.token ?? ""),
      config.JWT_PLAYBACK_SECRET,
      { algorithms: ["HS256"] },
    ) as jwt.JwtPayload;
    if (
      p.scope !== "episode-playback" ||
      p.episodeId !== req.params.id ||
      !liveSession(p.sid, p.sub)
    )
      throw new Error();
  } catch {
    throw new ApiError(
      401,
      "PLAYBACK_TOKEN_INVALID",
      "Renueva el acceso al capítulo.",
    );
  }
  const { asset } = media(String(req.params.id));
  const size = fs.statSync(asset.video_path).size;
  res.set({
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "Content-Type": asset.mime_type,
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
    await pipeline(fs.createReadStream(asset.video_path, range), res);
  } catch (e) {
    if (!res.destroyed) throw e;
  }
});
episodePlayback.post(
  "/episodes/:id/playback-token",
  requireAuth,
  (req, res) => {
    const { episode } = media(String(req.params.id));
    const token = jwt.sign(
      {
        sub: req.user!.sub,
        sid: req.user!.sid,
        episodeId: episode.id,
        scope: "episode-playback",
      },
      config.JWT_PLAYBACK_SECRET,
      {
        algorithm: "HS256",
        expiresIn: config.PLAYBACK_TOKEN_TTL as jwt.SignOptions["expiresIn"],
      },
    );
    const p = jwt.decode(token) as jwt.JwtPayload;
    res.json({
      data: {
        streamUrl: `/api/v1/episodes/${episode.id}/stream?token=${token}`,
        expiresAt: new Date(p.exp! * 1000).toISOString(),
      },
    });
  },
);
episodePlayback.get("/episodes/:id/progress", requireAuth, (req, res) => {
  const { episode, asset } = media(String(req.params.id));
  res.json({ data: progress(req.user!, episode.id, asset.duration_seconds) });
});
episodePlayback.put("/episodes/:id/progress", requireAuth, (req, res) => {
  const { episode, asset } = media(String(req.params.id));
  const p = z
    .object({
      positionSeconds: z.number().finite().min(0),
      completed: z.boolean().default(false),
    })
    .parse(req.body);
  const position = Math.min(p.positionSeconds, asset.duration_seconds);
  db.prepare(
    "INSERT INTO episode_progress VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,episode_id) DO UPDATE SET position_seconds=excluded.position_seconds,duration_seconds=excluded.duration_seconds,completed=excluded.completed,updated_at=excluded.updated_at",
  ).run(
    req.user!.sub,
    episode.id,
    position,
    asset.duration_seconds,
    Number(p.completed),
    new Date().toISOString(),
  );
  res.json({ data: progress(req.user!, episode.id, asset.duration_seconds) });
});
episodePlayback.get("/series/:id/watch", requireAuth, (req, res) => {
  const series = seriesContent("series", String(req.params.id));
  const rows = db
    .prepare(
      `SELECT e.id,e.title,e.number,s.number AS seasonNumber,s.id AS seasonId,a.duration_seconds AS durationSeconds,
      COALESCE(p.position_seconds,0) AS positionSeconds,COALESCE(p.completed,0) AS completed,p.updated_at AS watchedAt
    FROM episodes e JOIN seasons s ON s.id=e.season_id JOIN media_assets a ON a.id=e.media_id
    LEFT JOIN episode_progress p ON p.episode_id=e.id AND p.user_id=?
    WHERE s.series_id=? AND s.status='published' AND e.status='published' AND a.video_path IS NOT NULL
    ORDER BY s.number,e.number,e.id`,
    )
    .all(req.user!.sub, series.id);
  res.json({
    data: rows.map((row: any) => ({ ...row, completed: !!row.completed })),
  });
});
