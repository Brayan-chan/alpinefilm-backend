import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { config } from "./config.js";
import { ApiError } from "./security.js";
const exec = promisify(execFile);
export function storage() {
  const s = fs.statfsSync(config.videoDir);
  return {
    totalBytes: s.blocks * s.bsize,
    freeBytes: s.bavail * s.bsize,
    usedBytes: (s.blocks - s.bfree) * s.bsize,
  };
}
export function ensureSpace(bytes: number, directory = config.uploadDir) {
  const s = fs.statfsSync(directory);
  if (s.bavail * s.bsize < bytes + config.MIN_FREE_BYTES)
    throw new ApiError(
      507,
      "INSUFFICIENT_STORAGE",
      "No hay espacio suficiente.",
    );
}
export async function probe(file: string, allowSourceContainers = false) {
  let out: string;
  try {
    ({ stdout: out } = await exec(
      config.FFPROBE_PATH,
      ["-v", "error", "-show_format", "-show_streams", "-of", "json", file],
      { timeout: 60_000, maxBuffer: 1024 * 1024 },
    ));
  } catch (e: any) {
    if (e.code === "ENOENT")
      throw new ApiError(
        503,
        "FFPROBE_UNAVAILABLE",
        "ffprobe no está instalado.",
      );
    throw new ApiError(
      422,
      "INVALID_VIDEO",
      "El archivo no es un video válido.",
    );
  }
  let p: any;
  try { p = JSON.parse(out); } catch { throw new ApiError(422,"INVALID_VIDEO","Respuesta inválida de ffprobe."); }
  const
    video = p.streams?.find((s: any) => s.codec_type === "video" && !s.disposition?.attached_pic),
    audio = p.streams?.find((s: any) => s.codec_type === "audio");
  const duration = Number(p.format?.duration ?? video?.duration);
  if (!video || !Number.isFinite(duration) || duration <= 0)
    throw new ApiError(
      422,
      "INVALID_VIDEO",
      "No se pudo obtener la duración del video.",
    );
  // Store valid MP4 video regardless of codec; decoding belongs to the player.
  const transportStream = p.format?.format_name === "mpegts";
  const formats = String(p.format?.format_name).split(",");
  const matroska = formats.includes("matroska");
  if (!formats.includes("mp4") && !(allowSourceContainers && (transportStream || matroska)))
    throw new ApiError(
      422,
      "UNSUPPORTED_VIDEO",
      "El contenedor no es compatible. Se admiten MP4, MKV y MPEG-TS.",
    );
  return {
    transportStream,
    needsRemux: transportStream || matroska,
    container: matroska ? "matroska" : transportStream ? "mpegts" : "mp4",
    audioTracks: p.streams.filter((s: any) => s.codec_type === "audio").length,
    subtitleCodecs: p.streams.filter((s: any) => s.codec_type === "subtitle").map((s: any) => s.codec_name) as string[],
    duration,
    videoCodec: video.codec_name,
    audioCodec: audio?.codec_name ?? null,
    width: video.width,
    height: video.height,
  };
}
export function safeRemove(file: string | null | undefined, root: string) {
  if (!file) return;
  const relative = path.relative(root, file);
  if (relative.startsWith("..") || path.isAbsolute(relative))
    throw new Error("Archivo fuera del almacenamiento");
  fs.rmSync(file, { force: true });
}
export function parseRange(
  header: string,
  size: number,
): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!m || (!m[1] && !m[2])) return null;
  let start: number, end: number;
  if (!m[1]) {
    const suffix = Number(m[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Number(m[2]) : size - 1;
  }
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= size ||
    end < start
  )
    return null;
  return { start, end: Math.min(end, size - 1) };
}

// One stream-copy process at a time on the home server. No video decoding or encoding.
let remuxing = false;
export async function prepareVideo(input: string, output: string) {
  if (remuxing)
    throw new ApiError(
      409,
      "PREPARATION_BUSY",
      "El servidor está preparando otro video. Reintenta cuando termine.",
    );
  remuxing = true;
  try {
    const source = await probe(input, true);
    if (source.subtitleCodecs.some((codec) => !["subrip", "ass", "ssa", "webvtt", "mov_text", "text"].includes(codec)))
      throw new ApiError(422, "UNSUPPORTED_SUBTITLE", "El video contiene subtítulos gráficos que no se pueden conservar en MP4. Se conserva el original.");
    ensureSpace(Math.ceil(fs.statSync(input).size * 1.1), config.videoDir);
    await exec(
      config.FFMPEG_PATH,
      [
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-n",
        "-i",
        input,
        "-map",
        "0:v:0",
        "-map",
        "0:a?",
        "-c",
        "copy",
        "-map",
        "0:s?",
        "-c:s",
        "mov_text",
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
        output,
      ],
      { timeout: 30 * 60_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 },
    );
    const result = await probe(output);
    if (result.audioTracks !== source.audioTracks || result.subtitleCodecs.length !== source.subtitleCodecs.length)
      throw new ApiError(422, "VIDEO_PREPARATION_FAILED", "No se conservaron todas las pistas. Se conserva el original.");
    return result;
  } catch (e: any) {
    if (e instanceof ApiError) throw e;
    throw new ApiError(
      e.code === "ENOENT" ? 503 : 422,
      e.code === "ENOENT" ? "FFMPEG_UNAVAILABLE" : "VIDEO_PREPARATION_FAILED",
      e.code === "ENOENT"
        ? "Falta ffmpeg en el servidor para preparar este video."
        : "No se pudo preparar el video automáticamente. La subida se conserva para reintentar.",
    );
  } finally {
    remuxing = false;
  }
}

// Compatibility for existing integrations and tests.
export const remuxTransportStream = prepareVideo;
