import { db } from './db.js';
import { ApiError } from './security.js';

// Both owners use the same upload/preparation service. Movie HTTP routes stay compatible.
export function videoTarget(input: { movieId?: string; episodeId?: string }) {
  if (input.movieId) {
    const movie = db.prepare('SELECT id FROM movies WHERE id=?').get(input.movieId);
    if (!movie) throw new ApiError(404,'MOVIE_NOT_FOUND','Película no encontrada.');
    return { mediaId: movie.id as string, movieId: movie.id as string, episodeId: null };
  }
  const episode = db.prepare('SELECT id,media_id FROM episodes WHERE id=?').get(input.episodeId);
  if (!episode) throw new ApiError(404,'EPISODE_NOT_FOUND','Capítulo no encontrado.');
  return { mediaId: episode.media_id as string, movieId: null, episodeId: episode.id as string };
}
export function setVideoStatus(mediaId: string, status?: string) {
  const asset = db.prepare('SELECT video_path FROM media_assets WHERE id=?').get(mediaId);
  if (!asset) throw new ApiError(404,'VIDEO_NOT_FOUND','Contenido no encontrado.');
  const next = status ?? (asset.video_path ? 'hidden' : 'draft');
  const stamp = new Date().toISOString();
  db.prepare('UPDATE movies SET status=?,updated_at=? WHERE id=?').run(next,stamp,mediaId);
  db.prepare('UPDATE episodes SET status=?,updated_at=? WHERE media_id=?').run(next,stamp,mediaId);
}
export function saveVideo(mediaId: string, file: string, size: number, info: {
  duration: number; videoCodec: string; audioCodec: string | null; width: number; height: number;
}) {
  const values = [file,size,info.duration,info.videoCodec,info.audioCodec,info.width,info.height,new Date().toISOString(),mediaId];
  db.prepare(`UPDATE media_assets SET video_path=?,mime_type='video/mp4',file_size=?,duration_seconds=?,
    video_codec=?,audio_codec=?,width=?,height=?,updated_at=? WHERE id=?`).run(...values);
  // Legacy columns are retained for old APKs and routes; all new code uses media_assets.
  db.prepare(`UPDATE movies SET video_path=?,mime_type='video/mp4',file_size=?,duration_seconds=?,
    video_codec=?,audio_codec=?,width=?,height=?,updated_at=? WHERE id=?`).run(...values);
  setVideoStatus(mediaId,'hidden');
}
