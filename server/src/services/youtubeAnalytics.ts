import { google, youtubeAnalytics_v2, youtube_v3 } from "googleapis";
import type { AppConfigs, EnvConfig } from "../config.js";
import type { AppDb } from "../db/database.js";
import { evaluateCollaborations } from "./growthManager.js";
import { decryptToken } from "./oauthMonitor.js";

const hour = 3_600_000;
const windows = [[24, 2], [48, 4], [168, 12]] as const;
const statusKey = "youtube_analytics_last_scan";
const leaseKey = "youtube_analytics_scan_lease";
const ownerKey = "youtube_owner_analytics:";
const validId = /^[A-Za-z0-9_-]{11}$/;
type Token = { channel_slug: string; remote_account_id: string; access_token_enc: string;
  refresh_token_enc: string; expires_at: string | null };

export function youtubeAnalyticsStatus(db: AppDb) {
  const row = db.prepare("SELECT value FROM app_settings WHERE key=?").get(statusKey) as { value: string } | undefined;
  return row ? JSON.parse(row.value) as ScanReport : null;
}

type ScanReport = { checked_at: string; connected: number; scanned: number; saved: number; failed: string[];
  uploads_capped: string[] };

type OwnerReport = { status: "ok" | "no_data" | "permission_required" | "unavailable"; start: string; end: string;
  checked_at: string; avg_pct_viewed: number | null; subs_gained: number | null };
export function youtubeOwnerAnalytics(db: AppDb, configs: AppConfigs) {
  const data = db.prepare("SELECT value FROM app_settings WHERE key=?");
  return Object.entries(configs.channelsFile.channels).flatMap(([slug, channel]) => {
    const row = data.get(ownerKey + slug) as { value: string } | undefined;
    return row ? [{ channel_slug: slug, brand_name: channel.brand_name, ...JSON.parse(row.value) as OwnerReport }] : [];
  });
}
function youtubeDate(ts: number) {
  return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: "America/Los_Angeles" }).format(ts);
}

function authFor(token: Token, env: EnvConfig) {
  const auth = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET);
  const expires = Date.parse(token.expires_at || "");
  auth.setCredentials({
    access_token: decryptToken(token.access_token_enc, env.tokenEncryptionKey) || undefined,
    refresh_token: decryptToken(token.refresh_token_enc, env.tokenEncryptionKey) || undefined,
    expiry_date: Number.isFinite(expires) ? expires : undefined,
  });
  return auth;
}

function count(value: string | null | undefined) {
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return null;
  return Number(value);
}

export function createYouTubeAnalyticsCollector(db: AppDb, configs: AppConfigs, env: EnvConfig,
  deps: { now?: () => number; client?: (token: Token) => Pick<youtube_v3.Youtube, "playlistItems" | "videos">;
    ownerClient?: (token: Token) => youtubeAnalytics_v2.Youtubeanalytics["reports"] } = {}) {
  const now = deps.now ?? Date.now;
  const setting = db.prepare("INSERT INTO app_settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at");
  const claim = db.prepare("INSERT INTO app_settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at WHERE app_settings.updated_at <= ?");
  const mapped = db.prepare("SELECT content_id FROM scheduled_posts WHERE channel_slug=? AND platform='youtube' AND state='published' AND remote_post_id=? ORDER BY id DESC LIMIT 1");
  const exists = db.prepare("SELECT 1 FROM analytics_snapshots WHERE channel_slug=? AND content_id=? AND platform='youtube' AND ABS(age_hours-?) <= ? LIMIT 1");
  const insert = db.prepare("INSERT INTO analytics_snapshots (channel_slug,content_id,platform,age_hours,views,likes,comments,captured_at,source) VALUES (?,?,'youtube',?,?,?,?,?,'youtube_public')");
  const bumpExperiment = db.prepare("UPDATE experiments_log SET views_48h=?, updated_at=? WHERE channel_slug=? AND content_id=?");
  const options = { timeout: 5500, retry: false };
  const latestOwner = db.prepare("SELECT updated_at FROM app_settings WHERE key=?");

  async function scanOwner(token: Token) {
    const key = ownerKey + token.channel_slug;
    const timestamp = now();
    const prior = latestOwner.get(key) as { updated_at: string } | undefined;
    if (prior && timestamp - Date.parse(prior.updated_at) < 24 * hour) return;
    if (deps.client && !deps.ownerClient) return; // offline test harness
    const checked_at = new Date(timestamp).toISOString();
    const end = youtubeDate(timestamp - 24 * hour);
    const start = youtubeDate(timestamp - 28 * 24 * hour);
    const report: OwnerReport = { status: "no_data", start, end, checked_at, avg_pct_viewed: null, subs_gained: null };
    try {
      const api = deps.ownerClient?.(token) ?? google.youtubeAnalytics({ version: "v2", auth: authFor(token, env) }).reports;
      const res = await api.query({
        ids: "channel==" + token.remote_account_id, startDate: start, endDate: end,
        metrics: "averageViewPercentage,subscribersGained",
      }, options);
      const row = res.data.rows?.[0];
      const headers = res.data.columnHeaders ?? [];
      for (const [metric, key] of [["averageViewPercentage", "avg_pct_viewed"], ["subscribersGained", "subs_gained"]] as const) {
        const value = row?.[headers.findIndex(header => header.name === metric)];
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) report[key] = value;
      }
      if (report.avg_pct_viewed !== null || report.subs_gained !== null) report.status = "ok";
    } catch (error) {
      const info = error as { response?: { status?: number; data?: { error?: { errors?: { reason?: string }[] } } } };
      const reason = info.response?.data?.error?.errors?.[0]?.reason;
      report.status = info.response?.status === 401 || reason === "insufficientPermissions" || reason === "forbidden"
        ? "permission_required" : "unavailable";
    }
    setting.run(key, JSON.stringify(report), checked_at);
  }

  return async function scan(manual = false) {
    const started = now();
    // Also serializes the internal scheduler, Hostinger cron and manual button across processes.
    if (!claim.run(leaseKey, "1", new Date(started).toISOString(),
      new Date(started - (manual ? 5 * 60_000 : 30 * 60_000)).toISOString()).changes) {
      return { report: youtubeAnalyticsStatus(db), cached: true };
    }
    const tokens = (db.prepare("SELECT channel_slug, remote_account_id, access_token_enc, refresh_token_enc, expires_at FROM oauth_tokens WHERE provider='youtube' AND status IN ('connected','expiring_soon') AND account_key=channel_slug || ':youtube'").all() as Token[]).filter(token => {
      if (!Object.hasOwn(configs.channelsFile.channels, token.channel_slug) || !/^UC[A-Za-z0-9_-]{22}$/.test(token.remote_account_id)) return false;
      const channel = configs.channelsFile.channels[token.channel_slug];
      return !channel.youtube_channel_id || channel.youtube_channel_id === token.remote_account_id;
    });
    const report: ScanReport = { checked_at: "", connected: tokens.length, scanned: 0, saved: 0, failed: [], uploads_capped: [] };
    const pending = tokens.slice();
    await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
      while (pending.length) {
        const token = pending.shift()!;
        const slug = token.channel_slug;
        try {
          const yt = deps.client?.(token) ?? google.youtube({ version: "v3", auth: authFor(token, env) });
          const ids = new Set<string>();
          let pageToken: string | undefined;
          // Scan up to 100 recent uploads; filter ages before consuming another quota unit.
          for (let page = 0; page < 2; page++) {
            const response = await yt.playlistItems.list({
              part: ["contentDetails"], playlistId: "UU" + token.remote_account_id.slice(2), maxResults: 50, pageToken,
            }, options);
            for (const item of response.data.items ?? []) {
              const id = item.contentDetails?.videoId;
              const published = Date.parse(item.contentDetails?.videoPublishedAt || "");
              const age = (now() - published) / hour;
              if (id && validId.test(id) && (!Number.isFinite(age) || windows.some(([at, tolerance]) => Math.abs(age - at) <= tolerance + 0.25))) ids.add(id);
            }
            pageToken = response.data.nextPageToken || undefined;
            if (!pageToken) break;
            if (page === 1) report.uploads_capped.push(slug);
          }
          const list = [...ids];
          for (let offset = 0; offset < list.length; offset += 50) {
            const response = await yt.videos.list({ part: ["snippet", "statistics", "status"], id: list.slice(offset, offset + 50) }, options);
            const sampled = now();
            const capturedAt = new Date(sampled).toISOString();
            for (const video of response.data.items ?? []) {
              if (!video.id || !ids.has(video.id) || video.status?.privacyStatus !== "public" ||
                video.snippet?.channelId !== token.remote_account_id ||
                (video.snippet?.liveBroadcastContent && video.snippet.liveBroadcastContent !== "none")) continue;
              const published = Date.parse(video.snippet.publishedAt || "");
              const age = (sampled - published) / hour;
              const views = count(video.statistics?.viewCount);
              if (views === null) continue;
              const band = windows.find(([at, tolerance]) => Math.abs(age - at) <= tolerance);
              if (!band) continue;
              // Match Studio-uploaded videos to their experiment assignment; outside uploads still count toward channel growth.
              const receipt = mapped.get(slug, video.id) as { content_id: string } | undefined;
              const content = receipt?.content_id ?? "youtube:" + video.id;
              // Prefer taking a first measurement just after the milestone, not at its early edge.
              if (age < band[0] || exists.get(slug, content, ...band)) continue;
              insert.run(slug, content, age, views, count(video.statistics?.likeCount) ?? 0, count(video.statistics?.commentCount) ?? 0, capturedAt);
              if (band[0] === 48 && receipt) bumpExperiment.run(views, capturedAt, slug, content);
              report.saved++;
            }
          }
          report.scanned++;
        } catch {
          report.failed.push(slug);
        }
        await scanOwner(token);
      }
    }));
    if (report.saved) evaluateCollaborations(db, configs);
    report.checked_at = new Date(now()).toISOString();
    setting.run(statusKey, JSON.stringify(report), report.checked_at);
    return { report, cached: false };
  };
}

