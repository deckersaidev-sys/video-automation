import { BskyAgent } from "@atproto/api";
import { formatForMirror } from "../captionSanitizer.js";
import { PublishResult } from "./youtube.js";

export async function publishToBluesky(params: {
  handle?: string;
  appPassword?: string;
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

  const agent = new BskyAgent({ service: "https://bsky.social" });
  await agent.login({ identifier, password });

  const { mainText, replyText } = formatForMirror({
    platform: "bluesky",
    caption: params.caption,
    youtubeUrl: params.youtubeUrl,
  });

  const fullText = replyText ? `${mainText.slice(0, 220)}\n\n${replyText}`.slice(0, 300) : mainText.slice(0, 300);
  const res = await agent.post({ text: fullText, createdAt: new Date().toISOString() });
  const rkey = res.uri.split("/").pop();
  return {
    ok: true,
    remotePostId: res.uri,
    liveUrl: `https://bsky.app/profile/${identifier}/post/${rkey}`,
  };
}
