import fs from "node:fs";
import path from "node:path";
import { google } from "googleapis";
import { ChannelConfig } from "../../config.js";
import { formatForYouTube } from "../captionSanitizer.js";

export interface PublishResult {
  ok: boolean;
  remotePostId?: string;
  liveUrl?: string;
  error?: string;
}

function resolveMediaStream(mediaUrl: string, mediaDir: string): fs.ReadStream | null {
  if (mediaUrl.startsWith("/media/")) {
    const localPath = path.join(mediaDir, mediaUrl.replace(/^\/media\//, ""));
    if (fs.existsSync(localPath)) return fs.createReadStream(localPath);
  }
  if (fs.existsSync(mediaUrl)) return fs.createReadStream(mediaUrl);
  return null;
}

export async function publishToYouTube(params: {
  channel: ChannelConfig;
  job: any;
  accessToken?: string;
  refreshToken?: string;
  mediaDir: string;
  dryRun: boolean;
}): Promise<PublishResult> {
  if (params.dryRun) {
    const mockId = `dry_${params.job.content_id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 11)}`;
    const liveUrl =
      params.job.format === "short"
        ? `https://www.youtube.com/shorts/${mockId}`
        : `https://www.youtube.com/watch?v=${mockId}`;
    return { ok: true, remotePostId: mockId, liveUrl };
  }

  if (!params.accessToken && !params.refreshToken) {
    return { ok: false, error: "YouTube OAuth token not connected for channel" };
  }

  const oauth2 = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET
  );
  oauth2.setCredentials({
    access_token: params.accessToken,
    refresh_token: params.refreshToken,
  });

  const yt = google.youtube({ version: "v3", auth: oauth2 });
  const description = formatForYouTube({
    caption: params.job.caption || "",
    chapters: params.job.chapters,
    sources: JSON.parse(params.job.sources_json || "[]"),
    hashtags: JSON.parse(params.job.hashtags_json || "[]"),
    disclosure: params.job.disclosure,
  });

  let mediaBody: any = resolveMediaStream(params.job.video_url, params.mediaDir);
  if (!mediaBody && params.job.video_url.startsWith("http")) {
    const resp = await fetch(params.job.video_url);
    if (!resp.ok || !resp.body) {
      return { ok: false, error: `Failed to fetch R2 video URL (${resp.status})` };
    }
    mediaBody = resp.body;
  }
  if (!mediaBody) {
    return { ok: false, error: `Video asset not accessible: ${params.job.video_url}` };
  }

  const insertRes = await yt.videos.insert({
    part: ["snippet", "status"],
    requestBody: {
      snippet: {
        title: params.job.title,
        description,
        defaultLanguage: params.job.language,
        categoryId: "27", // Education
      },
      status: {
        privacyStatus: "public",
        selfDeclaredMadeForKids: false,
        ...(params.job.contains_realistic_ai ? { containsSyntheticMedia: true } : {}),
      } as any,
    },
    media: {
      mimeType: "video/mp4",
      body: mediaBody,
    },
  });

  const videoId = insertRes.data.id;
  if (!videoId) {
    return { ok: false, error: "YouTube upload did not return a video ID" };
  }

  if (params.channel.phone_verified && params.job.cover_url) {
    const thumbStream = resolveMediaStream(params.job.cover_url, params.mediaDir);
    if (thumbStream) {
      await yt.thumbnails.set({ videoId, media: { mimeType: "image/png", body: thumbStream } }).catch(() => {});
    }
  }

  const liveUrl =
    params.job.format === "short"
      ? `https://www.youtube.com/shorts/${videoId}`
      : `https://www.youtube.com/watch?v=${videoId}`;
  return { ok: true, remotePostId: videoId, liveUrl };
}

export async function postYouTubeFirstComment(params: {
  videoId: string;
  text: string;
  accessToken?: string;
  refreshToken?: string;
  dryRun: boolean;
}): Promise<{ ok: boolean; commentId?: string; error?: string }> {
  if (!params.text.trim()) return { ok: false, error: "Empty comment text" };
  if (params.dryRun) {
    return { ok: true, commentId: `dry_cmt_${params.videoId}` };
  }
  if (!params.accessToken && !params.refreshToken) {
    return { ok: false, error: "No YouTube OAuth token" };
  }
  const oauth2 = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET
  );
  oauth2.setCredentials({ access_token: params.accessToken, refresh_token: params.refreshToken });
  const yt = google.youtube({ version: "v3", auth: oauth2 });
  const res = await yt.commentThreads.insert({
    part: ["snippet"],
    requestBody: {
      snippet: {
        videoId: params.videoId,
        topLevelComment: { snippet: { textOriginal: params.text } },
      },
    },
  });
  return { ok: true, commentId: res.data.id || undefined };
}
