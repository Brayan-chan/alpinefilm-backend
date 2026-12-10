import { episodePlayback } from "./episode-playback.js";
import { seriesRouter } from "./series.js";
import crypto from "node:crypto";
import fs from "node:fs";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import multer from "multer";
import { ZodError } from "zod";
import { config } from "./config.js";
import { db } from "./db.js";
import { ApiError, error, requireAdmin, requireAuth } from "./security.js";
import { storage } from "./media.js";
import { auth } from "./auth.js";
import { uploads } from "./uploads.js";
import { library } from "./library.js";
export const app = express();
app.disable("x-powered-by");
if (config.TRUST_PROXY)
  app.set(
    "trust proxy",
    config.TRUST_PROXY.split(",").map((s) => s.trim()),
  );
app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(
  cors({
    origin:
      config.CORS_ORIGINS === "*"
        ? "*"
        : config.CORS_ORIGINS
          ? config.CORS_ORIGINS.split(",").map((s) => s.trim())
          : false,
    exposedHeaders: [
      "Upload-Offset",
      "Upload-Length",
      "Upload-Expires",
      "Content-Range",
      "Accept-Ranges",
    ],
  }),
);
app.use((req, res, next) => {
  req.requestId = crypto.randomUUID();
  res.set("X-Request-Id", req.requestId);
  next();
});
morgan.token("id", (req) => (req as Request).requestId);
morgan.token("safe-path", (req) => (req as Request).path);
if (config.NODE_ENV !== "test")
  app.use(morgan(":id :method :safe-path :status :response-time ms"));
app.use(express.json({ limit: "1mb" }));
app.get("/api/v1/health", (_req, res) => {
  try {
    db.prepare("SELECT 1").get();
    fs.accessSync(config.videoDir, fs.constants.R_OK | fs.constants.W_OK);
    fs.accessSync(config.uploadDir, fs.constants.R_OK | fs.constants.W_OK);
    res.json({
      data: {
        ok: true,
        version: "1.2.0",
        database: "connected",
        storage: "available",
        uptimeSeconds: Math.floor(process.uptime()),
      },
    });
  } catch {
    res.status(503).json({ data: { ok: false } });
  }
});
app.get("/api/v1/config", requireAuth, (_req, res) =>
  res.json({
    data: {
      version: "1.2.0",
      chunkSize: config.UPLOAD_CHUNK_BYTES,
      maxVideoBytes: config.MAX_VIDEO_BYTES,
      maxPosterBytes: config.MAX_POSTER_BYTES,
      maxSubtitleBytes: config.MAX_SUBTITLE_BYTES,
      videoFormat: "MP4",
      transcoding: false,
      acceptedVideoContainers: ["mp4", "matroska", "mpegts"],
      asynchronousPreparation: true,
    },
  }),
);
app.get("/api/v1/storage", requireAuth, requireAdmin, (_req, res) =>
  res.json({ data: storage() }),
);
app.use("/api/v1", auth);
app.use("/api/v1/admin/uploads", uploads);
app.use("/api/v1", episodePlayback);
app.use("/api/v1", library);
app.use("/api/v1", seriesRouter);
app.use((req, _res, next) =>
  next(new ApiError(404, "NOT_FOUND", "Ruta no encontrada.")),
);
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(err);
  if (res.destroyed) return;
  if (err instanceof ZodError)
    return res
      .status(400)
      .json(
        error(
          "VALIDATION_ERROR",
          "Datos inválidos.",
          req.requestId,
          err.flatten(),
        ),
      );
  if (err instanceof ApiError)
    return res
      .status(err.status)
      .json(error(err.code, err.message, req.requestId, err.details));
  if (err instanceof multer.MulterError)
    return res
      .status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400)
      .json(
        error(
          "INVALID_UPLOAD",
          "Archivo demasiado grande o formulario inválido.",
          req.requestId,
        ),
      );
  if (err.type === "entity.parse.failed" || err.type === "entity.too.large")
    return res
      .status(err.status)
      .json(
        error(
          "INVALID_JSON",
          "JSON inválido o demasiado grande.",
          req.requestId,
        ),
      );
  if (err.code === "ENOSPC")
    return res
      .status(507)
      .json(error("INSUFFICIENT_STORAGE", "Disco lleno.", req.requestId));
  if (err.code === "ENOENT")
    return res
      .status(404)
      .json(error("FILE_NOT_FOUND", "Archivo no disponible.", req.requestId));
  console.error(req.requestId, err.code ?? err.name);
  res
    .status(500)
    .json(
      error("INTERNAL_ERROR", "Error interno del servidor.", req.requestId),
    );
});
