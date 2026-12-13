import { AppConfigs } from "../config.js";
import { AppDb } from "../db/database.js";

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[m - 1] + s[m]) / 2 : s[m];
}

export function evaluateCollaborations(db: AppDb, configs: AppConfigs): any[] {
  const pairings = configs.policy.collaborations?.legal_pairings || {};
  const snaps = db
    .prepare(
      `SELECT channel_slug, content_id, views, age_hours FROM analytics_snapshots
       WHERE platform = 'youtube' AND age_hours >= 20 ORDER BY captured_at DESC`
    )
    .all() as Array<{ channel_slug: string; content_id: string; views: number; age_hours: number }>;

  const byChannel: Record<string, Array<{ content_id: string; views: number }>> = {};
  for (const s of snaps) {
    byChannel[s.channel_slug] ||= [];
    if (!byChannel[s.channel_slug].some((x) => x.content_id === s.content_id)) {
      byChannel[s.channel_slug].push({ content_id: s.content_id, views: s.views });
    }
  }

  const now = new Date().toISOString();
  const created: any[] = [];

  for (const [slug, items] of Object.entries(byChannel)) {
    if (items.length < 2) continue;
    const med = median(items.map((x) => x.views));
    const channelRules = pairings[slug];
    if (!channelRules) continue;
    const targets: string[] = Array.from(new Set(Object.values(channelRules).flat() as string[]));

    for (const item of items) {
      if (item.views <= med || item.views < 200) continue;
      for (const target of targets.slice(0, 2)) {
        const exists = db
          .prepare(
            `SELECT id FROM collab_alerts WHERE source_channel_slug = ? AND target_channel_slug = ? AND content_id = ?`
          )
          .get(slug, target, item.content_id);
        if (exists) continue;
        const res = db
          .prepare(
            `INSERT INTO collab_alerts (source_channel_slug, target_channel_slug, content_id, views_24h, channel_median_24h, status, created_at)
             VALUES (?, ?, ?, ?, ?, 'pending', ?)`
          )
          .run(slug, target, item.content_id, item.views, Math.round(med), now);
        created.push({ id: Number(res.lastInsertRowid), source: slug, target, content_id: item.content_id, views: item.views });
      }
    }
  }
  return created;
}

export function findLongformCandidates(db: AppDb): any[] {
  const snaps = db
    .prepare(
      `SELECT a.channel_slug, a.content_id, a.views, a.avg_pct_viewed, a.subs_gained, j.title
       FROM analytics_snapshots a
       JOIN jobs j ON j.content_id = a.content_id
       WHERE a.platform = 'youtube' AND j.format = 'short'
       ORDER BY a.views DESC`
    )
    .all() as Array<any>;

  const medians: Record<string, number> = {};
  const grouped: Record<string, number[]> = {};
  for (const s of snaps) {
    grouped[s.channel_slug] ||= [];
    grouped[s.channel_slug].push(s.views);
  }
  for (const [slug, arr] of Object.entries(grouped)) {
    medians[slug] = median(arr);
  }

  return snaps.filter((s) => {
    const med = medians[s.channel_slug] || 0;
    const hasChildLong = db
      .prepare(`SELECT id FROM jobs WHERE format = 'long' AND title LIKE ?`)
      .get(`%${s.title.slice(0, 14)}%`);
    return !hasChildLong && s.views >= Math.max(500, med * 1.4) && s.avg_pct_viewed >= 55;
  });
}

export function computeSeriesScoreboard(db: AppDb): any[] {
  return db
    .prepare(
      `SELECT channel_slug, COUNT(*) as videos,
              ROUND(AVG(views_48h), 0) as avg_views_48h,
              ROUND(AVG(subs_per_1k), 2) as avg_subs_per_1k
       FROM experiments_log
       WHERE views_48h IS NOT NULL
       GROUP BY channel_slug`
    )
    .all();
}
