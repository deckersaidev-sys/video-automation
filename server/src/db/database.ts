import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AppConfigs, resolveDestinationAccountKey } from "../config.js";

export type AppDb = DatabaseSync;

export function openDatabase(dbPath: string, configs: AppConfigs): AppDb {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS channels (
      slug TEXT PRIMARY KEY,
      brand_name TEXT NOT NULL,
      youtube_handle TEXT NOT NULL,
      youtube_channel_id TEXT NOT NULL DEFAULT '',
      language TEXT NOT NULL,
      default_format TEXT NOT NULL DEFAULT 'short',
      approval_mode TEXT NOT NULL DEFAULT 'ramp',
      human_verify_first_n INTEGER NOT NULL DEFAULT 3,
      verified_published_count INTEGER NOT NULL DEFAULT 0,
      paused INTEGER NOT NULL DEFAULT 0,
      config_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS oauth_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      account_key TEXT NOT NULL,
      channel_slug TEXT,
      remote_account_id TEXT NOT NULL DEFAULT '',
      remote_account_name TEXT NOT NULL DEFAULT '',
      access_token_enc TEXT NOT NULL DEFAULT '',
      refresh_token_enc TEXT NOT NULL DEFAULT '',
      expires_at TEXT,
      scopes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'disconnected',
      last_error TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(provider, account_key)
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      content_id TEXT NOT NULL UNIQUE,
      channel_slug TEXT NOT NULL,
      format TEXT NOT NULL DEFAULT 'short',
      language TEXT NOT NULL,
      title TEXT NOT NULL,
      caption TEXT NOT NULL DEFAULT '',
      chapters TEXT,
      hashtags_json TEXT NOT NULL DEFAULT '[]',
      sources_json TEXT NOT NULL DEFAULT '[]',
      disclosure TEXT NOT NULL DEFAULT '',
      contains_realistic_ai INTEGER NOT NULL DEFAULT 0,
      style_family TEXT NOT NULL DEFAULT '',
      cta_variant TEXT NOT NULL DEFAULT '',
      hook_preset TEXT NOT NULL DEFAULT '',
      experiment_id TEXT,
      experiment_arm TEXT,
      video_url TEXT NOT NULL,
      cover_url TEXT,
      thumb_b_url TEXT,
      qa_sheets_json TEXT NOT NULL DEFAULT '{}',
      video_sha256 TEXT NOT NULL,
      script_sha256 TEXT NOT NULL,
      qa_passed INTEGER NOT NULL DEFAULT 0,
      duration_seconds REAL NOT NULL DEFAULT 0,
      parent_longform_job_id TEXT,
      is_breaking_trend INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending_review',
      rejection_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (channel_slug) REFERENCES channels(slug)
    );

    CREATE TABLE IF NOT EXISTS scheduled_posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER NOT NULL,
      content_id TEXT NOT NULL,
      channel_slug TEXT NOT NULL,
      platform TEXT NOT NULL,
      integration_key TEXT NOT NULL DEFAULT '',
      publish_at TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'queued',
      remote_post_id TEXT,
      live_url TEXT,
      first_comment_posted INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      retry_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS approval_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      content_id TEXT NOT NULL,
      video_sha256 TEXT NOT NULL DEFAULT '',
      details_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS experiments_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      experiment_id TEXT NOT NULL,
      arm TEXT NOT NULL,
      job_id INTEGER,
      content_id TEXT NOT NULL,
      channel_slug TEXT NOT NULL,
      title TEXT NOT NULL,
      published_at TEXT,
      views_24h INTEGER,
      views_48h INTEGER,
      avg_pct_viewed REAL,
      stayed_to_watch REAL,
      subs_gained INTEGER,
      subs_per_1k REAL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS analytics_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_slug TEXT NOT NULL,
      content_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      age_hours REAL NOT NULL DEFAULT 0,
      views INTEGER NOT NULL DEFAULT 0,
      likes INTEGER NOT NULL DEFAULT 0,
      comments INTEGER NOT NULL DEFAULT 0,
      subs_gained INTEGER NOT NULL DEFAULT 0,
      avg_pct_viewed REAL NOT NULL DEFAULT 0,
      stayed_to_watch REAL NOT NULL DEFAULT 0,
      captured_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS comments_inbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_slug TEXT NOT NULL,
      platform TEXT NOT NULL,
      remote_comment_id TEXT NOT NULL UNIQUE,
      video_content_id TEXT,
      author TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      is_topic_request INTEGER NOT NULL DEFAULT 0,
      promoted_to_sprint INTEGER NOT NULL DEFAULT 0,
      reply_text TEXT,
      replied_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS poll_packs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_slug TEXT NOT NULL,
      language TEXT NOT NULL,
      question TEXT NOT NULL,
      options_json TEXT NOT NULL,
      card_image_urls_json TEXT NOT NULL,
      social_visual_url TEXT,
      youtube_community_copy TEXT NOT NULL,
      threads_api_payload_json TEXT NOT NULL,
      threads_post_id TEXT,
      threads_live_url TEXT,
      threads_published_at TEXT,
      threads_attempted_at TEXT,
      youtube_marked_posted INTEGER NOT NULL DEFAULT 0,
      youtube_posted_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS trend_ideas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_slug TEXT NOT NULL,
      series TEXT NOT NULL DEFAULT '',
      language TEXT NOT NULL DEFAULT 'es',
      idea TEXT NOT NULL,
      source_note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'todo',
      job_content_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS collab_alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_channel_slug TEXT NOT NULL,
      target_channel_slug TEXT NOT NULL,
      content_id TEXT NOT NULL,
      views_24h INTEGER NOT NULL,
      channel_median_24h INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL
    );
  `);

  const analyticsCols = new Set((db.prepare("PRAGMA table_info(analytics_snapshots)").all() as Array<{ name: string }>).map(column => column.name));
  if (!analyticsCols.has("source")) db.exec("ALTER TABLE analytics_snapshots ADD COLUMN source TEXT NOT NULL DEFAULT 'legacy'");
  if (!analyticsCols.has("metric_flags")) db.exec("ALTER TABLE analytics_snapshots ADD COLUMN metric_flags INTEGER NOT NULL DEFAULT 0");
  db.exec("CREATE INDEX IF NOT EXISTS idx_analytics_age ON analytics_snapshots(platform, age_hours)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_analytics_content ON analytics_snapshots(channel_slug, content_id, platform)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_youtube_receipt ON scheduled_posts(channel_slug, platform, remote_post_id)");

  // Older databases keep all comments and saved drafts.
  const commentCols = new Set((db.prepare("PRAGMA table_info(comments_inbox)").all() as Array<{ name: string }>).map(column => column.name));
  if (!commentCols.has("video_title")) db.exec("ALTER TABLE comments_inbox ADD COLUMN video_title TEXT");
  if (!commentCols.has("reviewed_at")) db.exec("ALTER TABLE comments_inbox ADD COLUMN reviewed_at TEXT");


  const oauthCols = db.prepare(`PRAGMA table_info(oauth_tokens)`).all() as Array<{ name: string }>;
  const oauthColSet = new Set(oauthCols.map((c) => c.name));
  if (!oauthColSet.has("remote_account_id")) {
    db.exec(`ALTER TABLE oauth_tokens ADD COLUMN remote_account_id TEXT NOT NULL DEFAULT '';`);
  }
  if (!oauthColSet.has("remote_account_name")) {
    db.exec(`ALTER TABLE oauth_tokens ADD COLUMN remote_account_name TEXT NOT NULL DEFAULT '';`);
  }

  const pollCols = db.prepare(`PRAGMA table_info(poll_packs)`).all() as Array<{ name: string }>;
  const pollColSet = new Set(pollCols.map((c) => c.name));
  if (!pollColSet.has("threads_attempted_at")) db.exec("ALTER TABLE poll_packs ADD COLUMN threads_attempted_at TEXT");
  if (!pollColSet.has("threads_published_at")) {
    db.exec(`ALTER TABLE poll_packs ADD COLUMN threads_published_at TEXT;`);
  }
  if (!pollColSet.has("youtube_posted_at")) {
    db.exec(`ALTER TABLE poll_packs ADD COLUMN youtube_posted_at TEXT;`);
  }

  const now = new Date().toISOString();

  // Seed app settings
  const insertSetting = db.prepare(
    `INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`
  );
  insertSetting.run("global_pause", "0", now);

  // Seed or sync channels cleanly without clobbering live verified_published_count
  const upsertChannel = db.prepare(`
    INSERT INTO channels (
      slug, brand_name, youtube_handle, youtube_channel_id, language,
      default_format, approval_mode, human_verify_first_n, verified_published_count,
      paused, config_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET
      brand_name = excluded.brand_name,
      youtube_handle = excluded.youtube_handle,
      youtube_channel_id = excluded.youtube_channel_id,
      language = excluded.language,
      default_format = excluded.default_format,
      config_json = excluded.config_json,
      updated_at = excluded.updated_at
  `);

  for (const ch of Object.values(configs.channelsFile.channels)) {
    upsertChannel.run(
      ch.slug,
      ch.brand_name,
      ch.youtube_handle,
      ch.youtube_channel_id,
      ch.language,
      ch.default_format,
      ch.approval_mode,
      ch.human_verify_first_n,
      JSON.stringify(ch),
      now
    );

    // Seed disconnected OAuth placeholder rows for each destination
    for (const [platform, dest] of Object.entries(ch.destinations)) {
      const accountKey = resolveDestinationAccountKey(ch.slug, platform, dest);
      db.prepare(
        `INSERT OR IGNORE INTO oauth_tokens (provider, account_key, channel_slug, status, updated_at)
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        platform,
        accountKey,
        dest.hub || dest.token_key ? null : ch.slug,
        dest.mode === "manual_studio" ? "manual" : "disconnected",
        now
      );
    }
  }

  // Seed trend_ideas from playbook-sprint.json if empty
  const ideasCount = db.prepare(`SELECT COUNT(*) as c FROM trend_ideas`).get() as { c: number };
  if (ideasCount.c === 0 && configs.playbook?.channels) {
    const insertIdea = db.prepare(`
      INSERT INTO trend_ideas (channel_slug, series, language, idea, source_note, status, job_content_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const [slug, chPlaybook] of Object.entries<any>(configs.playbook.channels)) {
      if (!configs.channelsFile.channels[slug]) continue;
      for (const item of chPlaybook.ideas || []) {
        insertIdea.run(
          slug,
          chPlaybook.series || "",
          chPlaybook.lang || "es",
          item.idea,
          "playbook-sprint",
          item.status || "todo",
          item.job || null,
          now,
          now
        );
      }
    }
  }

  return db;
}

export function getGlobalPause(db: AppDb): boolean {
  const row = db.prepare(`SELECT value FROM app_settings WHERE key = 'global_pause'`).get() as { value: string } | undefined;
  return row?.value === "1";
}

export function setGlobalPause(db: AppDb, paused: boolean): void {
  db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('global_pause', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(
    paused ? "1" : "0",
    new Date().toISOString()
  );
}
