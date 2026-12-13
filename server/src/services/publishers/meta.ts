import { formatForMirror, sanitizeForFacebook } from "../captionSanitizer.js";
import { PublishResult } from "./youtube.js";

export async function publishInstagramReel(params: {
  igUserId: string;
  videoPublicUrl: string;
  caption: string;
  accessToken?: string;
  dryRun: boolean;
  jobIdStr: string;
}): Promise<PublishResult> {
  if (params.dryRun) {
    const id = `ig_dry_${params.jobIdStr.slice(0, 10)}`;
    return { ok: true, remotePostId: id, liveUrl: `https://www.instagram.com/reel/${id}/` };
  }
  if (!params.accessToken || !params.igUserId) {
    return { ok: false, error: "Instagram token or IG user ID missing" };
  }
  if (!params.videoPublicUrl.startsWith("https://")) {
    return { ok: false, error: "Instagram Reels Graph API requires a public HTTPS video URL (set R2)" };
  }

  const graphVer = process.env.META_GRAPH_VERSION || "v21.0";
  const createResp = await fetch(`https://graph.facebook.com/${graphVer}/${params.igUserId}/media`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      media_type: "REELS",
      video_url: params.videoPublicUrl,
      caption: params.caption.slice(0, 2200),
      share_to_feed: true,
      access_token: params.accessToken,
    }),
  });
  const created = (await createResp.json()) as any;
  if (!createResp.ok || !created.id) {
    return { ok: false, error: `IG container failed: ${JSON.stringify(created)}` };
  }

  // Poll container status up to ~60s
  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 4000));
    const stResp = await fetch(
      `https://graph.facebook.com/${graphVer}/${created.id}?fields=status_code&access_token=${encodeURIComponent(params.accessToken)}`
    );
    const stData = (await stResp.json()) as any;
    if (stData.status_code === "FINISHED") break;
    if (stData.status_code === "ERROR") {
      return { ok: false, error: `IG container error: ${JSON.stringify(stData)}` };
    }
  }

  const pubResp = await fetch(`https://graph.facebook.com/${graphVer}/${params.igUserId}/media_publish`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ creation_id: created.id, access_token: params.accessToken }),
  });
  const pubData = (await pubResp.json()) as any;
  if (!pubResp.ok || !pubData.id) {
    return { ok: false, error: `IG publish failed: ${JSON.stringify(pubData)}` };
  }
  return { ok: true, remotePostId: pubData.id, liveUrl: `https://www.instagram.com/p/${pubData.id}/` };
}

export async function publishFacebookReel(params: {
  pageId: string;
  videoPublicUrl: string;
  caption: string;
  forbiddenTerms?: string[];
  accessToken?: string;
  dryRun: boolean;
  jobIdStr: string;
}): Promise<PublishResult> {
  const scrubbed = sanitizeForFacebook(params.caption, params.forbiddenTerms);
  if (params.dryRun) {
    const id = `fb_dry_${params.jobIdStr.slice(0, 10)}`;
    return { ok: true, remotePostId: id, liveUrl: `https://www.facebook.com/reel/${id}` };
  }
  if (!params.accessToken || !params.pageId) {
    return { ok: false, error: "Facebook Page token or Page ID missing" };
  }

  const graphVer = process.env.META_GRAPH_VERSION || "v21.0";
  const resp = await fetch(`https://graph.facebook.com/${graphVer}/${params.pageId}/videos`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      file_url: params.videoPublicUrl,
      description: scrubbed,
      access_token: params.accessToken,
    }),
  });
  const data = (await resp.json()) as any;
  if (!resp.ok || !data.id) {
    return { ok: false, error: `FB upload failed: ${JSON.stringify(data)}` };
  }
  return { ok: true, remotePostId: data.id, liveUrl: `https://www.facebook.com/reel/${data.id}` };
}

export async function publishThreadsPost(params: {
  threadsUserId: string;
  caption: string;
  videoPublicUrl?: string | null;
  youtubeUrl?: string | null;
  pollAttachment?: Record<string, string> | null;
  accessToken?: string;
  dryRun: boolean;
  jobIdStr: string;
}): Promise<PublishResult> {
  if (params.dryRun) {
    const id = `th_dry_${params.jobIdStr.slice(0, 10)}`;
    return { ok: true, remotePostId: id, liveUrl: `https://www.threads.net/@curio3dlab/post/${id}` };
  }
  if (!params.accessToken || !params.threadsUserId) {
    return { ok: false, error: "Threads token or user ID missing" };
  }

  const { mainText, replyText } = formatForMirror({
    platform: "threads",
    caption: params.caption,
    youtubeUrl: params.youtubeUrl,
  });

  const payload: Record<string, any> = {
    text: mainText,
    access_token: params.accessToken,
  };
  if (params.pollAttachment) {
    payload.media_type = "TEXT";
    payload.poll_attachment = params.pollAttachment;
  } else if (params.videoPublicUrl && params.videoPublicUrl.startsWith("https://")) {
    payload.media_type = "VIDEO";
    payload.video_url = params.videoPublicUrl;
  } else {
    payload.media_type = "TEXT";
  }

  const cResp = await fetch(`https://graph.threads.net/v1.0/${params.threadsUserId}/threads`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const cData = (await cResp.json()) as any;
  if (!cResp.ok || !cData.id) {
    return { ok: false, error: `Threads container failed: ${JSON.stringify(cData)}` };
  }

  if (payload.media_type === "VIDEO") {
    await new Promise((r) => setTimeout(r, 8000));
  }

  const pResp = await fetch(`https://graph.threads.net/v1.0/${params.threadsUserId}/threads_publish`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ creation_id: cData.id, access_token: params.accessToken }),
  });
  const pData = (await pResp.json()) as any;
  if (!pResp.ok || !pData.id) {
    return { ok: false, error: `Threads publish failed: ${JSON.stringify(pData)}` };
  }

  // Optional YouTube backlink in reply
  if (replyText) {
    const rCont = await fetch(`https://graph.threads.net/v1.0/${params.threadsUserId}/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        media_type: "TEXT",
        text: replyText,
        reply_to_id: pData.id,
        access_token: params.accessToken,
      }),
    }).then((r) => r.json() as any).catch(() => null);
    if (rCont?.id) {
      await fetch(`https://graph.threads.net/v1.0/${params.threadsUserId}/threads_publish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ creation_id: rCont.id, access_token: params.accessToken }),
      }).catch(() => {});
    }
  }

  return { ok: true, remotePostId: pData.id, liveUrl: `https://www.threads.net/@curio3dlab/post/${pData.id}` };
}
