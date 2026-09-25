import "dotenv/config";
import path from "node:path";
import { z } from "zod";
const schema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_PATH: z.string().default("./data/alpinefilm.sqlite"),
  VIDEO_DIR: z.string().default("./data/videos"),
  POSTER_DIR: z.string().default("./data/posters"),
  SUBTITLE_DIR: z.string().default("./data/subtitles"),
  UPLOAD_DIR: z.string().default("./data/uploads"),
  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_PLAYBACK_SECRET: z.string().min(32),
  REGISTRATION_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  REGISTRATION_INVITE_CODE: z.string().default(""),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().nonnegative().default(0),
  ACCESS_TOKEN_TTL: z
    .string()
    .regex(/^\d+[smhd]$/)
    .default("15m"),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  PLAYBACK_TOKEN_TTL: z
    .string()
    .regex(/^\d+[smhd]$/)
    .default("4h"),
  UPLOAD_CHUNK_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(32 * 1024 * 1024)
    .default(8 * 1024 * 1024),
  MAX_VIDEO_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .default(50 * 1024 ** 3),
  MIN_FREE_BYTES: z.coerce
    .number()
    .int()
    .nonnegative()
    .default(1024 ** 3),
  MAX_POSTER_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 1024 * 1024),
  MAX_SUBTITLE_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(2 * 1024 * 1024),
  CORS_ORIGINS: z.string().default(""),
  TRUST_PROXY: z.string().default(""),
  FFMPEG_PATH: z.string().default("ffmpeg"),
  FFPROBE_PATH: z.string().default("ffprobe"),
});
const parsed = schema.parse(process.env);
for (const key of [
  "JWT_ACCESS_SECRET",
  "JWT_PLAYBACK_SECRET",
  "REGISTRATION_INVITE_CODE",
] as const) {
  if (key === "REGISTRATION_INVITE_CODE" && !parsed.REGISTRATION_ENABLED)
    continue;
  if (/replace|development-|alpinefilm-dev|CHANGE_ME/i.test(parsed[key]))
    throw new Error(
      `${key}: sustituye el valor de ejemplo por un secreto aleatorio`,
    );
}
if (parsed.REGISTRATION_ENABLED && parsed.REGISTRATION_INVITE_CODE.length < 12)
  throw new Error(
    "El registro requiere un código de invitación de al menos 12 caracteres",
  );
if (parsed.JWT_ACCESS_SECRET === parsed.JWT_PLAYBACK_SECRET)
  throw new Error("Usa secretos JWT diferentes");
export const config = {
  ...parsed,
  databasePath: path.resolve(parsed.DATABASE_PATH),
  videoDir: path.resolve(parsed.VIDEO_DIR),
  posterDir: path.resolve(parsed.POSTER_DIR),
  subtitleDir: path.resolve(parsed.SUBTITLE_DIR),
  uploadDir: path.resolve(parsed.UPLOAD_DIR),
};
