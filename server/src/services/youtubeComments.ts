import { google } from "googleapis";
import type { AppConfigs, EnvConfig } from "../config.js";
import type { AppDb } from "../db/database.js";
import { decryptToken } from "./oauthMonitor.js";

const syncInterval = 15 * 60 * 1000;
const retryInterval = 60 * 1000;
type ConnectedYouTube = {
  channel_slug: string;
  remote_account_id: string;
  access_token_enc: string;
  refresh_token_enc: string;
  expires_at: string | null;
};

export function createYouTubeCommentSync(db: AppDb, configs: AppConfigs, env: EnvConfig) {
  let inFlight: ReturnType<typeof sync> | undefined;
  let previous: Awaited<ReturnType<typeof sync>> | undefined;
  let nextRun = 0;
  const upsert = db.prepare(`INSERT INTO comments_inbox
    (channel_slug, platform, remote_comment_id, video_content_id, video_title, author, text, is_topic_request, created_at)
    VALUES (?, 'youtube', ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(remote_comment_id) DO UPDATE SET author=excluded.author, text=excluded.text, video_title=COALESCE(excluded.video_title, comments_inbox.video_title)
    WHERE comments_inbox.platform='youtube' AND comments_inbox.channel_slug=excluded.channel_slug
    AND (comments_inbox.author<>excluded.author OR comments_inbox.text<>excluded.text OR (excluded.video_title IS NOT NULL AND comments_inbox.video_title IS NOT excluded.video_title))`);

  async function sync() {
    const tokens = db.prepare(`SELECT channel_slug, remote_account_id, access_token_enc, refresh_token_enc, expires_at
      FROM oauth_tokens WHERE provider='youtube' AND status IN ('connected','expiring_soon')
      AND remote_account_id IS NOT NULL AND account_key=channel_slug || ':youtube'`).all() as ConnectedYouTube[];
    const verified = tokens.filter(token => {
      if (!Object.hasOwn(configs.channelsFile.channels, token.channel_slug)) return false;
      const channel = configs.channelsFile.channels[token.channel_slug];
      return /^UC[A-Za-z0-9_-]{22}$/.test(token.remote_account_id)
        && (!channel.youtube_channel_id || channel.youtube_channel_id === token.remote_account_id);
    });
    let synced = 0;
    let changed = 0;
    const failed: string[] = [];
    const pending = verified.slice();
    await Promise.all(Array.from({ length: Math.min(3, pending.length) }, async () => {
      while (pending.length) {
        const token = pending.shift()!;
        try {
          const oauth = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET);
          const expiry = token.expires_at ? Date.parse(token.expires_at) : NaN;
          oauth.setCredentials({
            access_token: decryptToken(token.access_token_enc || "", env.tokenEncryptionKey) || undefined,
            refresh_token: decryptToken(token.refresh_token_enc || "", env.tokenEncryptionKey) || undefined,
            expiry_date: Number.isFinite(expiry) ? expiry : undefined,
          });
          const yt = google.youtube({ version: "v3", auth: oauth });
          const options = { timeout: 5500, retry: false };
          const response = await yt.commentThreads.list({
            part: ["snippet"], allThreadsRelatedToChannelId: token.remote_account_id,
            order: "time", textFormat: "plainText", moderationStatus: "published", maxResults: 50,
          }, options);
          const comments = (response.data.items || []).flatMap(thread => {
            const comment = thread.snippet?.topLevelComment;
            const detail = comment?.snippet;
            const videoId = detail?.videoId || thread.snippet?.videoId;
            if (!comment?.id || !videoId || !/^[A-Za-z0-9_-]{11}$/.test(videoId) ||
              !detail?.textDisplay || (detail.moderationStatus && detail.moderationStatus !== "published")) return [];
            const published = Date.parse(detail.publishedAt || "");
            if (!Number.isFinite(published)) return [];
            return [{
              id: comment.id, videoId, author: detail.authorDisplayName || "Viewer",
              text: detail.textDisplay, date: new Date(published).toISOString(),
            }];
          });
          if (comments.length) {
            const videos = await yt.videos.list({
              part: ["status", "snippet"], id: [...new Set(comments.map(comment => comment.videoId))],
            }, options);
            const publicOwned = new Map((videos.data.items || []).filter(video =>
              video.status?.privacyStatus === "public" && video.snippet?.channelId === token.remote_account_id
            ).map(video => [video.id, video.snippet?.title || null]));
            for (const comment of comments) {
              if (!publicOwned.has(comment.videoId)) continue;
              changed += Number(upsert.run(token.channel_slug, comment.id, comment.videoId, publicOwned.get(comment.videoId) ?? null, comment.author,
                comment.text, /[?¿]|\b(why|how|explain|please cover)\b/i.test(comment.text) ? 1 : 0, comment.date).changes);
            }
          }
          synced++;
        } catch {
          failed.push(token.channel_slug);
        }
      }
    }));
    return { synced, changed, failed, connected: verified.length, checked_at: new Date().toISOString() };
  }

  return async () => {
    if (inFlight) return { ...(await inFlight), cached: true };
    if (previous && Date.now() < nextRun) return { ...previous, cached: true };
    inFlight = sync();
    try {
      previous = await inFlight;
      nextRun = Date.now() + (previous.failed.length || !previous.connected ? retryInterval : syncInterval);
      return { ...previous, cached: false };
    } finally {
      inFlight = undefined;
    }
  };
}
