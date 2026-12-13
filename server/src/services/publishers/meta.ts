import { formatForMirror, sanitizeForFacebook } from "../captionSanitizer.js";
import { PublishResult } from "./youtube.js";

export function isNumericAssetId(val: unknown): val is string {
  return typeof val === "string" && /^\d+$/.test(val.trim());
}

export interface MetaInspectedPage {
  id: string;
  name: string;
  tasks: string[];
  page_access_token: string;
  instagram_business_account?: {
    id: string;
    username?: string;
  } | null;
}

export interface MetaInspectResult {
  ok: boolean;
  user?: { id: string; name?: string };
  app?: { id: string; name?: string; category?: string; raw?: Record<string, any> } | null;
  debug?: {
    app_id?: string;
    type?: string;
    application?: string;
    is_valid?: boolean;
    expires_at?: number;
    data_access_expires_at?: number;
    scopes?: string[];
  } | null;
  permissions: {
    granted: string[];
    missing_for_publishing: string[];
  };
  pages: MetaInspectedPage[];
  error?: string;
}

export interface ThreadsInspectResult {
  ok: boolean;
  id?: string;
  username?: string;
  name?: string;
  matched_expected_username: boolean;
  publishing_limit?: {
    checked: boolean;
    quota_usage?: number;
    config?: Record<string, any>;
    error?: string;
  };
  error?: string;
}

export async function exchangeForLongLivedMetaToken(params: {
  accessToken: string;
  appId: string;
  appSecret: string;
  graphVersion?: string;
}): Promise<{ ok: boolean; access_token?: string; expires_in?: number | null; error?: string }> {
  const graphVer = params.graphVersion || process.env.META_GRAPH_VERSION || "v21.0";
  const qs = new URLSearchParams({
    grant_type: "fb_exchange_token",
    client_id: params.appId,
    client_secret: params.appSecret,
    fb_exchange_token: params.accessToken,
  });
  const resp = await fetch(`https://graph.facebook.com/${graphVer}/oauth/access_token?${qs.toString()}`);
  const data = (await resp.json()) as any;
  if (!resp.ok || !data.access_token) {
    return { ok: false, error: `Meta token exchange failed: ${data?.error?.message || JSON.stringify(data)}` };
  }
  return {
    ok: true,
    access_token: String(data.access_token),
    expires_in: typeof data.expires_in === "number" && data.expires_in > 0 ? Number(data.expires_in) : null,
  };
}

export async function debugMetaToken(params: {
  inputToken: string;
  appId?: string;
  appSecret?: string;
  graphVersion?: string;
}): Promise<MetaInspectResult["debug"]> {
  const graphVer = params.graphVersion || process.env.META_GRAPH_VERSION || "v21.0";
  const tok = params.inputToken.trim();
  if (!tok || !params.appId || !params.appSecret) {
    return null;
  }
  const appTok = `${params.appId}|${params.appSecret}`;
  try {
    const resp = await fetch(
      `https://graph.facebook.com/${graphVer}/debug_token?input_token=${encodeURIComponent(tok)}&access_token=${encodeURIComponent(appTok)}`
    );
    if (!resp.ok) return null;
    const dbgJson = (await resp.json()) as any;
    return dbgJson?.data || null;
  } catch {
    return null;
  }
}

export async function verifyInstagramTokenAccess(params: {
  igUserId: string;
  accessToken: string;
  expectedUsername: string;
  graphVersion?: string;
}): Promise<{ ok: boolean; id?: string; username?: string; error?: string }> {
  const graphVer = params.graphVersion || process.env.META_GRAPH_VERSION || "v21.0";
  const tok = params.accessToken.trim();
  if (!tok || !isNumericAssetId(params.igUserId)) {
    return { ok: false, error: "missing_token_or_non_numeric_ig_id" };
  }
  try {
    const resp = await fetch(
      `https://graph.facebook.com/${graphVer}/${params.igUserId}?fields=id,username&access_token=${encodeURIComponent(tok)}`
    );
    const data = (await resp.json()) as any;
    if (!resp.ok || !isNumericAssetId(data?.id) || String(data.id) !== params.igUserId) {
      return { ok: false, error: data?.error?.message || `HTTP ${resp.status}` };
    }
    const normExpected = params.expectedUsername.replace(/^@/, "").trim().toLowerCase();
    const normActual = String(data.username || "").replace(/^@/, "").trim().toLowerCase();
    if (!normActual || (normExpected && normActual !== normExpected)) {
      return {
        ok: false,
        id: String(data.id),
        username: data.username,
        error: `username_mismatch:${normActual || "(empty)"}!=@${normExpected}`,
      };
    }
    return { ok: true, id: String(data.id), username: String(data.username) };
  } catch (err: any) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export async function inspectMetaAccessToken(params: {
  accessToken: string;
  appId?: string;
  appSecret?: string;
  graphVersion?: string;
}): Promise<MetaInspectResult> {
  const graphVer = params.graphVersion || process.env.META_GRAPH_VERSION || "v21.0";
  const token = params.accessToken.trim();
  if (!token) {
    return {
      ok: false,
      permissions: { granted: [], missing_for_publishing: [] },
      pages: [],
      error: "Meta access token is empty",
    };
  }

  const meResp = await fetch(
    `https://graph.facebook.com/${graphVer}/me?fields=id,name&access_token=${encodeURIComponent(token)}`
  );
  const meData = (await meResp.json()) as any;
  if (!meResp.ok || !isNumericAssetId(meData?.id)) {
    return {
      ok: false,
      permissions: { granted: [], missing_for_publishing: [] },
      pages: [],
      error: `Meta /me lookup failed: ${meData?.error?.message || JSON.stringify(meData)}`,
    };
  }

  const permResp = await fetch(
    `https://graph.facebook.com/${graphVer}/me/permissions?access_token=${encodeURIComponent(token)}`
  );
  const permData = (await permResp.json()) as any;
  const granted = Array.isArray(permData?.data)
    ? permData.data.filter((p: any) => p.status === "granted" && typeof p.permission === "string").map((p: any) => p.permission)
    : [];
  const required = [
    "pages_show_list",
    "pages_read_engagement",
    "pages_manage_posts",
    "instagram_basic",
    "instagram_content_publish",
  ];
  const missing = required.filter((r) => !granted.includes(r));

  const accResp = await fetch(
    `https://graph.facebook.com/${graphVer}/me/accounts?fields=id,name,access_token,tasks,instagram_business_account{id,username},connected_instagram_account{id,username}&limit=100&access_token=${encodeURIComponent(token)}`
  );
  const accData = (await accResp.json()) as any;
  if (!accResp.ok) {
    return {
      ok: false,
      user: { id: String(meData.id), name: meData.name },
      permissions: { granted, missing_for_publishing: missing },
      pages: [],
      error: `Meta /me/accounts failed: ${accData?.error?.message || JSON.stringify(accData)}`,
    };
  }

  const pages: MetaInspectedPage[] = (Array.isArray(accData?.data) ? accData.data : [])
    .filter((p: any) => isNumericAssetId(p?.id))
    .map((p: any) => {
      const igObj = isNumericAssetId(p?.instagram_business_account?.id)
        ? p.instagram_business_account
        : isNumericAssetId(p?.connected_instagram_account?.id)
          ? p.connected_instagram_account
          : null;
      return {
        id: String(p.id),
        name: String(p.name || ""),
        tasks: Array.isArray(p.tasks) ? p.tasks : [],
        page_access_token: String(p.access_token || ""),
        instagram_business_account: igObj
          ? {
              id: String(igObj.id),
              username: igObj.username,
            }
          : null,
      };
    });

  // Fallback 1: direct per-page IG lookup (long-lived tokens can omit nested IG in /me/accounts)
  for (const page of pages) {
    if (page.instagram_business_account) continue;
    const candidateTokens = [...new Set([token, page.page_access_token].filter(Boolean))];
    for (const candTok of candidateTokens) {
      try {
        const pResp = await fetch(
          `https://graph.facebook.com/${graphVer}/${page.id}?fields=instagram_business_account{id,username},connected_instagram_account{id,username}&access_token=${encodeURIComponent(candTok)}`
        );
        if (!pResp.ok) continue;
        const pData = (await pResp.json()) as any;
        const igRaw = isNumericAssetId(pData?.instagram_business_account?.id)
          ? pData.instagram_business_account
          : isNumericAssetId(pData?.connected_instagram_account?.id)
            ? pData.connected_instagram_account
            : null;
        if (igRaw) {
          page.instagram_business_account = {
            id: String(igRaw.id),
            username: igRaw.username,
          };
          break;
        }
      } catch {
        // continue fallback token
      }
    }
  }

  // Fallback 2: hydrate missing IG username by ID so strict handle identity check has verified username
  for (const page of pages) {
    const ig = page.instagram_business_account;
    if (!ig || !isNumericAssetId(ig.id) || (ig.username && String(ig.username).trim())) continue;
    const candidateTokens = [...new Set([token, page.page_access_token].filter(Boolean))];
    for (const candTok of candidateTokens) {
      try {
        const igResp = await fetch(
          `https://graph.facebook.com/${graphVer}/${ig.id}?fields=id,username&access_token=${encodeURIComponent(candTok)}`
        );
        if (!igResp.ok) continue;
        const igData = (await igResp.json()) as any;
        if (igData?.username) {
          ig.username = String(igData.username);
          break;
        }
      } catch {
        // continue fallback token
      }
    }
  }

  let debug: MetaInspectResult["debug"] = null;
  let app: MetaInspectResult["app"] = null;
  if (params.appId && params.appSecret) {
    const appTok = `${params.appId}|${params.appSecret}`;
    const [dbgRes, appResp] = await Promise.all([
      debugMetaToken({ inputToken: token, appId: params.appId, appSecret: params.appSecret, graphVersion: graphVer }),
      fetch(
        `https://graph.facebook.com/${graphVer}/${params.appId}?fields=id,name,category,link&access_token=${encodeURIComponent(appTok)}`
      ).catch(() => null),
    ]);
    debug = dbgRes;
    if (appResp?.ok) {
      const appJson = (await appResp.json()) as any;
      if (appJson?.id) app = { id: String(appJson.id), name: appJson.name, category: appJson.category, raw: appJson };
    }
  }

  return {
    ok: true,
    user: { id: String(meData.id), name: meData.name },
    app,
    debug,
    permissions: { granted, missing_for_publishing: missing },
    pages,
  };
}

export async function inspectThreadsAccessToken(params: {
  accessToken: string;
  expectedUsername?: string;
}): Promise<ThreadsInspectResult> {
  const token = params.accessToken.trim();
  if (!token) {
    return { ok: false, matched_expected_username: false, error: "Threads access token is empty" };
  }

  const meResp = await fetch(
    `https://graph.threads.net/v1.0/me?fields=id,username,name&access_token=${encodeURIComponent(token)}`
  );
  const meData = (await meResp.json()) as any;
  if (!meResp.ok || !isNumericAssetId(meData?.id)) {
    return {
      ok: false,
      matched_expected_username: false,
      error: `Threads /me lookup failed: ${meData?.error?.message || JSON.stringify(meData)}`,
    };
  }

  const expectedNorm = (params.expectedUsername || "curio3dlab").replace(/^@/, "").trim().toLowerCase();
  const actualNorm = String(meData.username || "").replace(/^@/, "").trim().toLowerCase();
  const matched = Boolean(actualNorm) && actualNorm === expectedNorm;

  let publishingLimit: ThreadsInspectResult["publishing_limit"] = { checked: false };
  try {
    const limResp = await fetch(
      `https://graph.threads.net/v1.0/${meData.id}/threads_publishing_limit?fields=quota_usage,config&access_token=${encodeURIComponent(token)}`
    );
    const limData = (await limResp.json()) as any;
    const item = Array.isArray(limData?.data) ? limData.data[0] : limData;
    if (limResp.ok) {
      publishingLimit = {
        checked: true,
        quota_usage: typeof item?.quota_usage === "number" ? item.quota_usage : 0,
        config: item?.config,
      };
    } else {
      publishingLimit = {
        checked: false,
        error: limData?.error?.message || JSON.stringify(limData),
      };
    }
  } catch (err: any) {
    publishingLimit = { checked: false, error: err?.message || String(err) };
  }

  return {
    ok: true,
    id: String(meData.id),
    username: meData.username,
    name: meData.name,
    matched_expected_username: matched,
    publishing_limit: publishingLimit,
  };
}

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
  if (!params.accessToken || !isNumericAssetId(params.igUserId)) {
    return { ok: false, error: `Instagram token missing or non-numeric IG user ID: ${params.igUserId || "(empty)"}` };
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
  if (!params.accessToken || !isNumericAssetId(params.pageId)) {
    return { ok: false, error: `Facebook Page token missing or non-numeric Page ID: ${params.pageId || "(empty)"}` };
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
  if (!params.accessToken || !isNumericAssetId(params.threadsUserId)) {
    return { ok: false, error: `Threads token missing or non-numeric Threads user ID: ${params.threadsUserId || "(empty)"}` };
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
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 4000));
      const stResp = await fetch(
        `https://graph.threads.net/v1.0/${cData.id}?fields=status,error_message&access_token=${encodeURIComponent(params.accessToken)}`
      );
      const stData = (await stResp.json()) as any;
      if (stData.status === "FINISHED") break;
      if (stData.status === "ERROR" || stData.status === "EXPIRED") {
        return { ok: false, error: `Threads container error: ${JSON.stringify(stData)}` };
      }
    }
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
