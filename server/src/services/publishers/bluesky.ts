import { BskyAgent } from "@atproto/api";
import { formatForMirror } from "../captionSanitizer.js";
import { PublishResult } from "./youtube.js";

export async function publishToBluesky(params: {
  handle?: string;
  appPassword?: string;
  expectedDid?: string;
  caption: string;
  youtubeUrl?: string | null;
  dryRun: boolean;
  jobIdStr: string;
}): Promise<PublishResult> {
  if (params.dryRun) {
    const id = `bsky_dry_${params.jobIdStr.slice(0, 10)}`;
    return { ok: true, remotePostId: id, liveUrl: `https://bsky.app/profile/curio3dlab.bsky.social/post/${id}` };
  }

  const identifier = params.handle || process.env.BLUESKY_HANDLE;
  const password = params.appPassword || process.env.BLUESKY_APP_PASSWORD;
  if (!identifier || !password) {
    return { ok: false, error: "Bluesky handle or app password missing" };
  }

  if (!params.youtubeUrl || !/^https:\/\/(?:www\.)?(?:youtube\.com\/(?:watch\?v=|shorts\/)|youtu\.be\/)[A-Za-z0-9_-]{11}(?:[?&].*)?$/.test(params.youtubeUrl)) {
    return { ok: false, error: "Bluesky mirror needs a published YouTube link" };
  }
  const agent = new BskyAgent({ service: "https://bsky.social" });
  try {
    const login = await agent.login({ identifier, password });
    if (params.expectedDid && login.data.did !== params.expectedDid) {
      return { ok: false, error: "Bluesky session no longer matches the verified shared account" };
    }
  } catch {
    return { ok: false, error: "Bluesky sign-in failed; reconnect the shared app password" };
  }

  const { mainText } = formatForMirror({
    platform: "bluesky",
    caption: params.caption,
    youtubeUrl: params.youtubeUrl,
  });

  const url = params.youtubeUrl;
  const prefix = [...mainText].slice(0, Math.min(220, 298 - url.length)).join("").trim();
  const fullText = prefix ? `${prefix}\n\n${url}` : url;
  const end = Buffer.byteLength(fullText);
  const res = await agent.post({
    text: fullText,
    facets: [{ index: { byteStart: end - Buffer.byteLength(url), byteEnd: end }, features: [{ $type: "app.bsky.richtext.facet#link", uri: url }] }],
    createdAt: new Date().toISOString(),
  });
  const rkey = res.uri.split("/").pop();
  return {
    ok: true,
    remotePostId: res.uri,
    liveUrl: `https://bsky.app/profile/${identifier}/post/${rkey}`,
  };
}
