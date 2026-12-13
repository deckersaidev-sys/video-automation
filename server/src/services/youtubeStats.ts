import { google } from "googleapis";
import { AppDb } from "../db/database.js";
import { ChannelConfig, EnvConfig } from "../config.js";
import { decryptToken } from "./oauthMonitor.js";

const publicVideoLimit = 10;
const ttlMs = 10 * 60 * 1000;
type TokenRow = { access_token_enc: string; refresh_token_enc: string; expires_at: string | null; remote_account_id: string | null };

function count(value: unknown): string | null {
  return typeof value === "string" && /^\d+$/.test(value) ? value : null;
}

export function createYouTubeStatsReader(db: AppDb, env: EnvConfig) {
  const cache = new Map<string, { until: number; result: Promise<unknown> }>();
  const ownToken = db.prepare(`SELECT access_token_enc, refresh_token_enc, expires_at, remote_account_id
    FROM oauth_tokens WHERE provider = 'youtube' AND account_key = ?
    AND status IN ('connected', 'expiring_soon')`);
  const publicTokens = db.prepare(`SELECT access_token_enc, refresh_token_enc, expires_at, remote_account_id
    FROM oauth_tokens WHERE provider = 'youtube' AND account_key <> ?
    AND status IN ('connected', 'expiring_soon') ORDER BY expires_at DESC LIMIT 1`);

  async function read(slug: string, config: ChannelConfig, includeVideos: boolean) {
    const accountKey = `${slug}:youtube`;
    const own = ownToken.get(accountKey) as TokenRow | undefined;
    const id = config.youtube_channel_id || own?.remote_account_id;
    const handle = config.youtube_handle;
    const empty = { subscribers: null, uploads: null, views: null, videos: null, updated_at: null };
    if (!id && !handle) return { ...empty, status: "channel_not_configured" };

    const fallback = publicTokens.get(accountKey) as TokenRow | undefined;
    const candidates = [own, fallback].filter((row): row is TokenRow => Boolean(row));
    if (!candidates.length) return { ...empty, status: "connect_required" };

    for (const token of candidates) {
      try {
        const oauth = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET);
        const expires = token.expires_at ? Date.parse(token.expires_at) : NaN;
        oauth.setCredentials({
          access_token: decryptToken(token.access_token_enc || "", env.tokenEncryptionKey) || undefined,
          refresh_token: decryptToken(token.refresh_token_enc || "", env.tokenEncryptionKey) || undefined,
          expiry_date: Number.isFinite(expires) ? expires : undefined,
        });
        const yt = google.youtube({ version: "v3", auth: oauth });
        const options = { timeout: 6000, retry: false };
        const channels = await yt.channels.list({
          part: ["statistics", "contentDetails"],
          ...(id ? { id: [id] } : { forHandle: handle }),
        }, options);
        const channel = channels.data.items?.[0];
        if (!channel?.id || (id && channel.id !== id)) return { ...empty, status: "channel_not_found" };
        const stats = channel.statistics;
        const result = {
          status: "ok",
          subscribers: stats?.hiddenSubscriberCount ? null : count(stats?.subscriberCount),
          subscribers_hidden: Boolean(stats?.hiddenSubscriberCount),
          uploads: count(stats?.videoCount),
          views: count(stats?.viewCount),
          videos: null,
          updated_at: new Date().toISOString(),
        };
        if (!includeVideos) return result;
        const uploads = channel.contentDetails?.relatedPlaylists?.uploads;
        if (!uploads) return { ...result, videos: [] };
        try {
          const playlist = await yt.playlistItems.list({
            part: ["contentDetails"], playlistId: uploads, maxResults: publicVideoLimit * 2,
          }, options);
          const ids = [...new Set((playlist.data.items || []).map(item => item.contentDetails?.videoId)
            .filter((value): value is string => Boolean(value && /^[A-Za-z0-9_-]{11}$/.test(value))))];
          if (!ids.length) return { ...result, videos: [] };
          const details = await yt.videos.list({ part: ["snippet", "statistics", "status"], id: ids }, options);
          const byId = new Map((details.data.items || []).filter(video =>
            video.id && video.status?.privacyStatus === "public" && video.snippet?.channelId === channel.id
            && video.snippet?.liveBroadcastContent !== "upcoming").map(video => [video.id, video]));
          const videos = ids.flatMap(videoId => {
            const video = byId.get(videoId);
            return video ? [{
              id: videoId, title: video.snippet?.title || "Untitled video",
              published_at: video.snippet?.publishedAt || null, views: count(video.statistics?.viewCount),
            }] : [];
          }).slice(0, publicVideoLimit);
          return { ...result, videos };
        } catch {
          return { ...result, videos_unavailable: true };
        }
      } catch {
        // Try the other verified connection for public data; never expose provider errors or tokens.
      }
    }
    return { ...empty, status: "youtube_unavailable" };
  }

  return function getYouTubeStats(slug: string, config: ChannelConfig, includeVideos: boolean) {
    const key = `${slug}:${includeVideos}`;
    const saved = cache.get(key);
    if (saved && saved.until > Date.now()) return saved.result;
    const entry = { until: Date.now() + ttlMs, result: read(slug, config, includeVideos).then(value => {
      if (value.status !== "ok" || ("videos_unavailable" in value && value.videos_unavailable)) {
        entry.until = Date.now() + 30_000;
      }
      return value;
    }) };
    cache.set(key, entry);
    return entry.result;
  };
}
