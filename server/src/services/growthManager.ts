import { AppConfigs } from "../config.js";
import { AppDb } from "../db/database.js";

type AgeSnapshot = {
  channel_slug: string;
  content_id: string;
  age_hours: number;
  views: number;
  avg_pct_viewed: number;
  subs_gained: number;
  metric_flags: number;
  source: string;
};

export function snapshotKey(channel: string, content: string) {
  return JSON.stringify([channel, content]);
}

export function selectYouTubeSnapshots(db: AppDb, hours: number, tolerance: number): Map<string, AgeSnapshot> {
  const rows = db.prepare(`SELECT channel_slug, content_id, age_hours, views, avg_pct_viewed, subs_gained, metric_flags, source
    FROM analytics_snapshots WHERE platform='youtube' AND age_hours BETWEEN ? AND ?
    ORDER BY ABS(age_hours - ?), captured_at DESC, id DESC`)
    .all(hours - tolerance, hours + tolerance, hours) as AgeSnapshot[];
  const selected = new Map<string, AgeSnapshot>();
  for (const row of rows) {
    const key = snapshotKey(row.channel_slug, row.content_id);
    if (!selected.has(key)) selected.set(key, row);
  }
  return selected;
}

export function channelGrowthScorecards(db: AppDb, configs: AppConfigs) {
  function atAge(hours: number, tolerance: number) {
    const channels = new Map<string, AgeSnapshot[]>();
    for (const sample of selectYouTubeSnapshots(db, hours, tolerance).values()) {
      if (!channels.has(sample.channel_slug)) channels.set(sample.channel_slug, []);
      channels.get(sample.channel_slug)!.push(sample);
    }
    return Object.entries(configs.channelsFile.channels).map(([slug, channel]) => {
      const samples = channels.get(slug) || [];
      const retention = samples.filter(sample => ((sample.metric_flags & 2) || (sample.source === "legacy" && sample.avg_pct_viewed > 0)) && sample.views > 0);
      const subscribers = samples.filter(sample => (sample.metric_flags & 1) || (sample.source === "legacy" && sample.subs_gained > 0));
      const retentionViews = retention.reduce((sum, sample) => sum + sample.views, 0);
      return {
        channel_slug: slug, brand_name: channel.brand_name, videos: samples.length,
        views: samples.length ? samples.reduce((sum, sample) => sum + sample.views, 0) : null,
        subs_gained: subscribers.length === samples.length && samples.length ? subscribers.reduce((sum, sample) => sum + sample.subs_gained, 0) : null,
        subscriber_videos: subscribers.length,
        avg_pct_viewed: retentionViews
          ? Math.round(10 * retention.reduce((sum, sample) => sum + sample.avg_pct_viewed * sample.views, 0) / retentionViews) / 10
          : null,
        retention_videos: retention.length,
      };
    }).sort((a, b) => b.videos - a.videos || (b.views ?? -1) - (a.views ?? -1) || a.brand_name.localeCompare(b.brand_name));
  }
  return { "24h": atAge(24, 2), "7d": atAge(168, 12) };
}

export function collaborationSuggestions(db: AppDb, configs: AppConfigs) {
  const pairings = configs.policy.collaborations?.legal_pairings || {};
  const rows = db.prepare(`SELECT a.*, j.title AS video_title FROM collab_alerts a
    LEFT JOIN jobs j ON j.content_id=a.content_id AND j.channel_slug=a.source_channel_slug
    ORDER BY a.id DESC LIMIT 50`).all() as Array<any>;
  return rows.map(alert => {
    const source = configs.channelsFile.channels[alert.source_channel_slug];
    const target = configs.channelsFile.channels[alert.target_channel_slug];
    const pairing = Object.entries(pairings[alert.source_channel_slug] || {}).find(([, set]) =>
      Array.isArray(set) && set.includes(alert.target_channel_slug));
    const title = alert.video_title ? `“${alert.video_title}”` : "the original video's question";
    const pitches: Record<string, [string, string]> = {
      animals: ["The two channels share an animal-science angle.", `Turn ${title} into a two-part Short: show the animal behavior on Pets, then reveal how it works on CurioNila.`],
      science_math: ["The science topic can move from a simple explanation to a visual demonstration.", `Use ${title} as Part 1, then make a 3D cutaway of the mechanism as Part 2.`],
      en_3d: ["Both channels are set up for English-language visual explainers.", `Make a companion to ${title}: start with the result, then use a different camera angle to reveal the mechanism. Cross-link the two original cuts.`],
      all: ["The source and target are an approved CurioNila pairing.", `Make a companion to ${title}: one channel shows the surprising behavior, the other explains the science behind it.`],
    };
    const [fit_reason, suggested_idea] = pitches[pairing?.[0] || ""] || [
      "This is an existing channel pairing; double-check audience fit before producing.",
      `Test a companion to ${title} that answers one follow-up question with a new visual demonstration.`,
    ];
    return { ...alert, source_name: source?.brand_name, target_name: target?.brand_name, fit_reason, suggested_idea };
  });
}


function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[m - 1] + s[m]) / 2 : s[m];
}

export function evaluateCollaborations(db: AppDb, configs: AppConfigs): any[] {
  const pairings = configs.policy.collaborations?.legal_pairings || {};
  const snaps = selectYouTubeSnapshots(db, 24, 2).values();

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
       JOIN jobs j ON j.content_id = a.content_id AND j.channel_slug = a.channel_slug
       WHERE a.platform = 'youtube' AND j.format = 'short' AND a.age_hours BETWEEN 156 AND 180
         AND a.id = (SELECT picked.id FROM analytics_snapshots picked
           WHERE picked.platform='youtube' AND picked.channel_slug=a.channel_slug AND picked.content_id=a.content_id
           AND picked.age_hours BETWEEN 156 AND 180
           ORDER BY ABS(picked.age_hours - 168), picked.captured_at DESC, picked.id DESC LIMIT 1)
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
