// Additive catalog migration. Legacy movie IDs and API contracts remain intact.
export function migrateSeries(db: any) {
  if (db.prepare('SELECT 1 FROM schema_migrations WHERE version=2').get()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE media_assets (
        id TEXT PRIMARY KEY, video_path TEXT, mime_type TEXT, file_size INTEGER,
        duration_seconds REAL, video_codec TEXT, audio_codec TEXT, width INTEGER, height INTEGER,
        updated_at TEXT NOT NULL
      );
      INSERT INTO media_assets SELECT id,video_path,mime_type,file_size,duration_seconds,
        video_codec,audio_codec,width,height,updated_at FROM movies;
      CREATE TABLE series (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        year INTEGER, genres_json TEXT NOT NULL DEFAULT '[]', poster_path TEXT,
        status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','hidden')),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE seasons (
        id TEXT PRIMARY KEY, series_id TEXT NOT NULL REFERENCES series(id) ON DELETE CASCADE,
        number INTEGER NOT NULL CHECK(number>=0), title TEXT,
        status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','published','hidden')),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(series_id,number)
      );
      CREATE TABLE episodes (
        id TEXT PRIMARY KEY, season_id TEXT NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
        media_id TEXT NOT NULL UNIQUE REFERENCES media_assets(id),
        number INTEGER NOT NULL CHECK(number>0), title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '', poster_path TEXT,
        status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','uploading','processing','published','hidden','error')),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(season_id,number)
      );
      CREATE TRIGGER episode_exclusive_asset BEFORE INSERT ON episodes BEGIN
        SELECT CASE WHEN EXISTS(SELECT 1 FROM movies WHERE id=new.media_id)
          THEN RAISE(ABORT,'Media already belongs to a movie') END;
      END;
      CREATE TABLE episode_progress (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
        position_seconds REAL NOT NULL CHECK(position_seconds>=0),
        duration_seconds REAL NOT NULL CHECK(duration_seconds>0),
        completed INTEGER NOT NULL DEFAULT 0 CHECK(completed IN (0,1)),
        updated_at TEXT NOT NULL, PRIMARY KEY(user_id,episode_id)
      );
      CREATE TABLE series_favorites (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        series_id TEXT NOT NULL REFERENCES series(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL, PRIMARY KEY(user_id,series_id)
      );
      CREATE TABLE media_subtitles (
        id TEXT PRIMARY KEY, media_id TEXT NOT NULL REFERENCES media_assets(id) ON DELETE CASCADE,
        language TEXT NOT NULL,label TEXT NOT NULL,path TEXT NOT NULL,format TEXT NOT NULL,created_at TEXT NOT NULL
      );
      INSERT INTO media_subtitles SELECT id,movie_id,language,label,path,format,created_at FROM subtitles;
      CREATE TRIGGER subtitle_asset_insert AFTER INSERT ON subtitles BEGIN
        INSERT INTO media_subtitles VALUES(new.id,new.movie_id,new.language,new.label,new.path,new.format,new.created_at);
      END;
      CREATE TRIGGER subtitle_asset_delete AFTER DELETE ON subtitles BEGIN
        DELETE FROM media_subtitles WHERE id=old.id;
      END;
      CREATE TRIGGER movie_asset_insert AFTER INSERT ON movies BEGIN
        INSERT INTO media_assets VALUES(new.id,new.video_path,new.mime_type,new.file_size,new.duration_seconds,
          new.video_codec,new.audio_codec,new.width,new.height,new.updated_at);
      END;
      CREATE TRIGGER movie_asset_update AFTER UPDATE OF video_path,mime_type,file_size,duration_seconds,video_codec,audio_codec,width,height ON movies BEGIN
        UPDATE media_assets SET video_path=new.video_path,mime_type=new.mime_type,file_size=new.file_size,
          duration_seconds=new.duration_seconds,video_codec=new.video_codec,audio_codec=new.audio_codec,
          width=new.width,height=new.height,updated_at=new.updated_at WHERE id=new.id;
      END;
      CREATE TRIGGER movie_asset_delete AFTER DELETE ON movies BEGIN
        DELETE FROM media_assets WHERE id=old.id;
      END;
      CREATE TRIGGER episode_asset_delete AFTER DELETE ON episodes BEGIN
        DELETE FROM media_assets WHERE id=old.media_id;
      END;
      ALTER TABLE uploads RENAME TO legacy_uploads;
      CREATE TABLE uploads (
        id TEXT PRIMARY KEY, movie_id TEXT REFERENCES movies(id) ON DELETE CASCADE,
        file_name TEXT NOT NULL,temporary_path TEXT NOT NULL,expected_size INTEGER NOT NULL,
        received_bytes INTEGER NOT NULL DEFAULT 0,mime_type TEXT NOT NULL,sha256_expected TEXT,
        status TEXT NOT NULL DEFAULT 'pending',expires_at TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
        media_id TEXT NOT NULL REFERENCES media_assets(id) ON DELETE CASCADE,
        episode_id TEXT REFERENCES episodes(id) ON DELETE CASCADE,
        CHECK((movie_id IS NOT NULL AND episode_id IS NULL AND media_id=movie_id) OR
          (movie_id IS NULL AND episode_id IS NOT NULL))
      );
      INSERT INTO uploads SELECT *,movie_id,NULL FROM legacy_uploads;
      DROP TABLE legacy_uploads;
      CREATE INDEX idx_uploads_status ON uploads(status);
      CREATE INDEX idx_uploads_media ON uploads(media_id,status);
      CREATE TRIGGER upload_episode_owner BEFORE INSERT ON uploads WHEN new.episode_id IS NOT NULL BEGIN
        SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM episodes WHERE id=new.episode_id AND media_id=new.media_id)
          THEN RAISE(ABORT,'Episode media mismatch') END;
      END;
      CREATE TABLE preparation_jobs (
        upload_id TEXT PRIMARY KEY REFERENCES uploads(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed')),
        error_code TEXT,error_message TEXT,updated_at TEXT NOT NULL
      );
    `);
    db.prepare('INSERT INTO schema_migrations VALUES(2,?)').run(new Date().toISOString());
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
