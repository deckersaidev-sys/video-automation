import crypto from "node:crypto";
import { FastifyInstance } from "fastify";
import { google } from "googleapis";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { AppConfigs, EnvConfig, resolveDestinationAccountKey } from "../config.js";
import { AppDb, getGlobalPause, setGlobalPause } from "../db/database.js";
import { appendAudit, approveJobManually, registerAndEvaluateJob, rejectJob } from "../services/approvalRamp.js";
import { sanitizeForFacebook } from "../services/captionSanitizer.js";
import { evaluateExperiments } from "../services/experimentEngine.js";
import { channelGrowthScorecards, collaborationSuggestions, computeSeriesScoreboard, evaluateCollaborations, findLongformCandidates } from "../services/growthManager.js";
import { checkAndRefreshTokens, decryptToken, encryptToken } from "../services/oauthMonitor.js";
import {
  debugMetaToken,
  exchangeForLongLivedMetaToken,
  inspectMetaAccessToken,
  inspectThreadsAccessToken,
  MetaInspectedPage,
  publishThreadsPost,
  verifyInstagramTokenAccess,
} from "../services/publishers/meta.js";
import { runQueueTick } from "../services/queueWorker.js";
import {
  getR2CleanupStatus,
  R2StorageClient,
  runDailyR2CleanupIfDue,
  runR2Cleanup,
} from "../services/r2Cleanup.js";
import { createYouTubeAnalyticsCollector, youtubeAnalyticsStatus, youtubeOwnerAnalytics } from "../services/youtubeAnalytics.js";
import { createYouTubeCommentSync, readYouTubeCommentSyncStatus } from "../services/youtubeComments.js";
import { installYouTubeScheduling } from "../services/youtubeScheduling.js";
import { createYouTubeStatsReader } from "../services/youtubeStats.js";
import { findNextLegalSlot, validateSlot } from "../services/slotGuard.js";

const sharedBlueskyEndpoint = "https://bsky.social/xrpc/com.atproto.server.createSession";

const JobInputSchema = z.object({
  content_id: z.string().min(2),
  channel_slug: z.string().min(2),
  format: z.enum(["short", "long"]).optional(),
  language: z.string().optional(),
  title: z.string().min(1),
  caption: z.string().optional(),
  chapters: z.string().nullable().optional(),
  hashtags: z.array(z.string()).optional(),
  sources: z.array(z.string()).optional(),
  disclosure: z.string().optional(),
  contains_realistic_ai: z.boolean().optional(),
  style_family: z.string().optional(),
  cta_variant: z.string().optional(),
  hook_preset: z.string().optional(),
  experiment_id: z.string().nullable().optional(),
  experiment_arm: z.string().nullable().optional(),
  video_url: z.string().min(1),
  cover_url: z.string().nullable().optional(),
  thumb_b_url: z.string().nullable().optional(),
  qa_sheets: z.record(z.string()).optional(),
  video_sha256: z.string().min(8),
  script_sha256: z.string().min(8),
  qa_passed: z.boolean(),
  duration_seconds: z.number().optional(),
  parent_longform_job_id: z.string().nullable().optional(),
  is_breaking_trend: z.boolean().optional(),
});

export function registerApiRoutes(
  app: FastifyInstance,
  db: AppDb,
  configs: AppConfigs,
  env: EnvConfig,
  options: { r2StorageClient?: R2StorageClient | null; scanYouTubeAnalytics?: ReturnType<typeof createYouTubeAnalyticsCollector> } = {}
): ReturnType<typeof installYouTubeScheduling> {
  const scanYouTubeAnalytics = options.scanYouTubeAnalytics ?? createYouTubeAnalyticsCollector(db, configs, env);
  // Timing-safe shared secret guard across /api routes when STUDIO_API_SECRET is configured
  app.addHook("onRequest", async (req, reply) => {
    if (!env.studioApiSecret) return;
    const pathname = req.url.split("?")[0];
    if (!pathname.startsWith("/api")) return;
    if (pathname === "/api/health" || pathname === "/api/oauth/google/callback") return;

    let provided = typeof req.headers["x-studio-secret"] === "string" ? req.headers["x-studio-secret"] : "";
    if (!provided && pathname === "/api/cron/tick") {
      try {
        provided = new URL(req.url, "http://localhost").searchParams.get("key") || "";
      } catch {
        provided = "";
      }
    }
    const expectedBuf = Buffer.from(env.studioApiSecret, "utf8");
    const providedBuf = Buffer.from(provided, "utf8");
    const ok =
      expectedBuf.length === providedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, providedBuf);
    if (!ok) {
      return reply.code(401).send({
        error: "Unauthorized: valid x-studio-secret required",
        auth_required: true,
      });
    }
  });

  app.get("/api/health", async () => {
    const chCount = (db.prepare(`SELECT COUNT(*) as c FROM channels`).get() as { c: number }).c;
    const pendingCount = (
      db.prepare(`SELECT COUNT(*) as c FROM jobs WHERE status = 'pending_review'`).get() as { c: number }
    ).c;
    return {
      ok: true,
      dry_run: env.dryRun,
      r2_cleanup_mode: env.r2CleanupMode,
      auth_protected: Boolean(env.studioApiSecret),
      global_pause: getGlobalPause(db),
      channels_count: chCount,
      pending_review_count: pendingCount,
      now: new Date().toISOString(),
    };
  });

  app.post("/api/settings/pause", async (req) => {
    const body = z.object({ paused: z.boolean() }).parse(req.body);
    setGlobalPause(db, body.paused);
    return { global_pause: getGlobalPause(db) };
  });

  const runBlueskyShares = installYouTubeScheduling(app, db, configs, env);

  app.get("/api/channels", async () => {
    const channels = db.prepare(`SELECT * FROM channels ORDER BY brand_name ASC`).all() as Array<any>;
    const tokens = db
      .prepare(
        `SELECT id, provider, account_key, channel_slug, remote_account_id, remote_account_name, expires_at, scopes, status, last_error, updated_at FROM oauth_tokens`
      )
      .all() as Array<any>;
    return {
      channels: channels.map((c) => {
        const cfg = JSON.parse(c.config_json);
        const destinations = Object.entries(cfg.destinations || {}).map(([platform, raw]) => {
          const dest = raw as { mode?: string; hub?: string; token_key?: string };
          const key = resolveDestinationAccountKey(c.slug, platform, dest);
          const token = tokens.find(t => t.provider === platform && t.account_key === key);
          if (platform === "bluesky") {
            // The shared Bluesky worker authenticates with server settings, not this OAuth table.
            const configured = Boolean(process.env.BLUESKY_HANDLE?.trim() && process.env.BLUESKY_APP_PASSWORD?.trim());
            const verified = Boolean(token?.status === "connected" && token.remote_account_id && token.scopes === "verified_app_password");
            return {
              platform,
              status: verified ? "connected" : configured ? "configured_unverified" : "configuration_missing",
              remote_account_id: verified ? token!.remote_account_id : "",
              shared: Boolean(dest.hub),
              detail: verified ? "The shared account was verified at connection. Bluesky posts text with a YouTube link." : configured
                ? "Credentials are set on the server; sign-in has not been verified. This is a text and link mirror, not a video upload."
                : "Configure both the Bluesky handle and a Bluesky app password on the server. This is a text and link mirror, not a video upload.",
            };
          }
          const status = platform === "tiktok" || dest.mode?.startsWith("manual") ? "manual" : token?.status || "not_connected";
          return { platform, status, remote_account_id: token?.remote_account_id || "", shared: Boolean(dest.hub) };
        });
        const destKeys = new Set(Object.entries(cfg.destinations || {}).map(([platform, d]) =>
          resolveDestinationAccountKey(c.slug, platform, d as any)));
        return {
          ...c,
          paused: Boolean(c.paused),
          config: cfg,
          destinations,
          tokens: tokens.filter((t) => t.channel_slug === c.slug || destKeys.has(t.account_key)),
        };
      }),
      shared_hubs: configs.channelsFile.shared_hubs,
      tokens,
    };
  });

  const getYouTubeStats = createYouTubeStatsReader(db, env);
  app.get("/api/channels/:slug/youtube-stats", async (req, reply) => {
    reply.header("Cache-Control", "private, no-store");
    // This uses the studio's connected Google credentials; never serve it on an unlocked instance.
    if (!env.studioApiSecret) return reply.code(503).send({ error: "Lock Studio before enabling YouTube statistics" });
    const { slug } = req.params as { slug: string };
    const { videos } = req.query as { videos?: string };
    const channel = Object.hasOwn(configs.channelsFile.channels, slug) ? configs.channelsFile.channels[slug] : undefined;
    if (!channel) return reply.code(404).send({ error: "Channel not found" });
    return getYouTubeStats(slug, channel, videos === "1");
  });

  app.patch("/api/channels/:slug", async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const body = z
      .object({
        approval_mode: z.enum(["ramp", "manual", "auto"]).optional(),
        human_verify_first_n: z.number().int().min(0).max(50).optional(),
        paused: z.boolean().optional(),
      })
      .parse(req.body);
    const cur = db.prepare(`SELECT * FROM channels WHERE slug = ?`).get(slug) as any;
    if (!cur) return reply.code(404).send({ error: "Channel not found" });

    db.prepare(
      `UPDATE channels SET approval_mode = ?, human_verify_first_n = ?, paused = ?, updated_at = ? WHERE slug = ?`
    ).run(
      body.approval_mode ?? cur.approval_mode,
      body.human_verify_first_n ?? cur.human_verify_first_n,
      body.paused === undefined ? cur.paused : body.paused ? 1 : 0,
      new Date().toISOString(),
      slug
    );
    return db.prepare(`SELECT * FROM channels WHERE slug = ?`).get(slug);
  });

  const upsertOauthToken = db.prepare(
    `INSERT INTO oauth_tokens (
       provider, account_key, channel_slug, remote_account_id, remote_account_name,
       access_token_enc, refresh_token_enc, expires_at, scopes, status, last_error, updated_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'connected', NULL, ?)
     ON CONFLICT(provider, account_key) DO UPDATE SET
       channel_slug = excluded.channel_slug,
       remote_account_id = COALESCE(NULLIF(excluded.remote_account_id, ''), oauth_tokens.remote_account_id),
       remote_account_name = COALESCE(NULLIF(excluded.remote_account_name, ''), oauth_tokens.remote_account_name),
       access_token_enc = excluded.access_token_enc,
       refresh_token_enc = COALESCE(NULLIF(excluded.refresh_token_enc, ''), oauth_tokens.refresh_token_enc),
       expires_at = excluded.expires_at,
       scopes = COALESCE(NULLIF(excluded.scopes, ''), oauth_tokens.scopes),
       status = 'connected',
       last_error = NULL,
       updated_at = excluded.updated_at`
  );

  app.post("/api/oauth/connect", async (req, reply) => {
    const body = z
      .object({
        provider: z.string(),
        account_key: z.string(),
        channel_slug: z.string().nullable().optional(),
        remote_account_id: z.string().default(""),
        remote_account_name: z.string().default(""),
        scopes: z.string().default(""),
        access_token: z.string().default(""),
        refresh_token: z.string().default(""),
        expires_in_seconds: z.number().nullable().optional(),
      })
      .parse(req.body);
    if (body.provider === "bluesky" || body.account_key === "hub:bluesky") {
      return reply.code(400).send({ error: "Use the shared Bluesky connection form." });
    }
    const expIso =
      body.expires_in_seconds === null
        ? null
        : new Date(Date.now() + (body.expires_in_seconds ?? 3600 * 24 * 60) * 1000).toISOString();
    const now = new Date().toISOString();
    upsertOauthToken.run(
      body.provider,
      body.account_key,
      body.channel_slug || null,
      body.remote_account_id,
      body.remote_account_name,
      encryptToken(body.access_token, env.tokenEncryptionKey),
      encryptToken(body.refresh_token, env.tokenEncryptionKey),
      expIso,
      body.scopes,
      now
    );
    return {
      ok: true,
      account_key: body.account_key,
      remote_account_id: body.remote_account_id,
      remote_account_name: body.remote_account_name,
      expires_at: expIso,
    };
  });

  function mapMetaAssets(pages: MetaInspectedPage[]) {
    const fbTargets: Array<{
      account_key: string;
      channel_slug: string | null;
      expected_page_id: string;
      brand_name: string;
      matched_page?: MetaInspectedPage;
    }> = [];

    const hub3d = configs.channelsFile.shared_hubs.facebook_3d_hub;
    if (hub3d) {
      fbTargets.push({
        account_key: "hub:facebook_3d_hub",
        channel_slug: null,
        expected_page_id: hub3d.page_id || "",
        brand_name: hub3d.brand_name || "Curio 3D Lab",
      });
    }
    for (const ch of Object.values(configs.channelsFile.channels)) {
      if (ch.destinations.facebook && !ch.destinations.facebook.hub && !ch.destinations.facebook.token_key) {
        fbTargets.push({
          account_key: `${ch.slug}:facebook`,
          channel_slug: ch.slug,
          expected_page_id: ch.destinations.facebook.page_id || "",
          brand_name: ch.brand_name,
        });
      }
    }

    const usedPageIds = new Set<string>();
    for (const t of fbTargets) {
      if (t.expected_page_id) {
        const hit = pages.find((p) => p.id === t.expected_page_id && !usedPageIds.has(p.id));
        if (hit) {
          t.matched_page = hit;
          usedPageIds.add(hit.id);
        }
      }
    }
    for (const t of fbTargets) {
      if (!t.matched_page) {
        const normBrand = t.brand_name.trim().toLowerCase();
        const hit = pages.find(
          (p) => !usedPageIds.has(p.id) && p.name.trim().toLowerCase() === normBrand
        );
        if (hit) {
          t.matched_page = hit;
          usedPageIds.add(hit.id);
        }
      }
    }

    const igTargets: Array<{
      account_key: string;
      channel_slug: string;
      expected_handle: string;
      linked_page?: MetaInspectedPage;
    }> = [];
    for (const ch of Object.values(configs.channelsFile.channels)) {
      if (ch.destinations.instagram && !ch.destinations.instagram.hub && !ch.destinations.instagram.token_key) {
        const normHandle = (ch.destinations.instagram.handle || "").replace(/^@/, "").trim().toLowerCase();
        const matchesExpectedHandle = (p?: MetaInspectedPage) => {
          if (!p?.instagram_business_account || !/^\d+$/.test(p.instagram_business_account.id)) return false;
          const actual = (p.instagram_business_account.username || "").replace(/^@/, "").trim().toLowerCase();
          return Boolean(actual) && (!normHandle || actual === normHandle);
        };
        const fbSibling = fbTargets.find((f) => f.channel_slug === ch.slug)?.matched_page;
        const byHandle = pages.find((p) => matchesExpectedHandle(p));
        const hit = matchesExpectedHandle(fbSibling) ? fbSibling : byHandle;
        igTargets.push({
          account_key: `${ch.slug}:instagram`,
          channel_slug: ch.slug,
          expected_handle: ch.destinations.instagram.handle || "",
          linked_page: hit,
        });
      }
    }

    return { fbTargets, igTargets };
  }

  app.post("/api/oauth/meta/inspect", async (req, reply) => {
    const body = z.object({ access_token: z.string().min(10) }).parse(req.body);
    const info = await inspectMetaAccessToken({
      accessToken: body.access_token,
      appId: process.env.META_APP_ID,
      appSecret: process.env.META_APP_SECRET,
    });
    if (!info.ok) {
      return reply.code(400).send({ error: info.error, permissions: info.permissions });
    }
    const { fbTargets, igTargets } = mapMetaAssets(info.pages);
    return {
      ok: true,
      app_id: process.env.META_APP_ID || info.debug?.app_id || "2098118924221538",
      app: info.app ? { id: info.app.id, name: info.app.name, category: info.app.category } : null,
      debug: info.debug,
      user: info.user,
      permissions: info.permissions,
      mapped_facebook: fbTargets.map((t) => ({
        account_key: t.account_key,
        channel_slug: t.channel_slug,
        expected_page_id: t.expected_page_id || null,
        brand_name: t.brand_name,
        matched: Boolean(t.matched_page),
        remote_account_id: t.matched_page?.id || null,
        remote_account_name: t.matched_page?.name || null,
        tasks: t.matched_page?.tasks || [],
      })),
      mapped_instagram: igTargets.map((t) => ({
        account_key: t.account_key,
        channel_slug: t.channel_slug,
        expected_handle: t.expected_handle,
        matched: Boolean(t.linked_page?.instagram_business_account),
        remote_account_id: t.linked_page?.instagram_business_account?.id || null,
        remote_account_name: t.linked_page?.instagram_business_account?.username
          ? `@${t.linked_page.instagram_business_account.username.replace(/^@/, "")}`
          : null,
        linked_page_id: t.linked_page?.id || null,
      })),
      visible_pages: info.pages.map(({ page_access_token: _tok, ...safe }) => safe),
    };
  });

  app.post("/api/oauth/meta/connect", async (req, reply) => {
    const body = z
      .object({
        access_token: z.string().min(10),
        confirm: z.boolean().default(false),
      })
      .parse(req.body);
    if (!body.confirm) {
      return reply.code(400).send({ error: "Explicit authorization confirm=true required to save Meta tokens" });
    }

    let userToken = body.access_token.trim();
    let userExpiresIn: number | null = null;
    const exchangeDiag: {
      attempted: boolean;
      ok: boolean;
      error: string | null;
      exchanged_expires_in: number | null;
    } = {
      attempted: false,
      ok: false,
      error: null,
      exchanged_expires_in: null,
    };

    if (process.env.META_APP_ID && process.env.META_APP_SECRET) {
      exchangeDiag.attempted = true;
      const exch = await exchangeForLongLivedMetaToken({
        accessToken: userToken,
        appId: process.env.META_APP_ID,
        appSecret: process.env.META_APP_SECRET,
      });
      if (exch.ok && exch.access_token) {
        userToken = exch.access_token;
        exchangeDiag.ok = true;
        exchangeDiag.exchanged_expires_in = exch.expires_in ?? null;
        userExpiresIn = exch.expires_in ?? null;
      } else {
        exchangeDiag.error = exch.error || "exchange_failed";
      }
    }

    const info = await inspectMetaAccessToken({
      accessToken: userToken,
      appId: process.env.META_APP_ID,
      appSecret: process.env.META_APP_SECRET,
    });
    if (!info.ok) {
      return reply.code(400).send({ error: info.error, permissions: info.permissions, exchange: exchangeDiag });
    }

    let userExpIso: string | null = null;
    if (typeof info.debug?.expires_at === "number") {
      if (info.debug.expires_at === 0) userExpIso = null;
      else if (info.debug.expires_at > 0) userExpIso = new Date(info.debug.expires_at * 1000).toISOString();
    } else if (userExpiresIn && userExpiresIn > 0) {
      userExpIso = new Date(Date.now() + userExpiresIn * 1000).toISOString();
    }

    const { fbTargets, igTargets } = mapMetaAssets(info.pages);
    const matchedFb = fbTargets.filter((t) => t.matched_page);
    const matchedIg = igTargets.filter((t) => t.linked_page?.instagram_business_account);
    if (matchedFb.length === 0 && matchedIg.length === 0) {
      return reply.code(400).send({
        error: "No expected CurioNila Facebook Pages or @curio_nila IG Business Account matched this token",
        permissions: info.permissions,
        exchange: exchangeDiag,
      });
    }

    const now = new Date().toISOString();
    const scopesStr = info.permissions.granted.join(",");
    const connected: Array<{
      provider: string;
      account_key: string;
      remote_account_id: string;
      remote_account_name: string;
      expires_at: string | null;
      lifetime: "never_expiring" | "expiring" | "unverified";
      token_source?: string;
    }> = [];
    const igFailed: string[] = [];

    for (const t of matchedFb) {
      const page = t.matched_page!;
      const tokToStore = page.page_access_token || userToken;
      let pageExpIso: string | null = page.page_access_token ? null : userExpIso;
      let pageLifetime: "never_expiring" | "expiring" | "unverified" = "unverified";
      if (process.env.META_APP_ID && process.env.META_APP_SECRET) {
        const pageDbg = await debugMetaToken({
          inputToken: tokToStore,
          appId: process.env.META_APP_ID,
          appSecret: process.env.META_APP_SECRET,
        });
        if (pageDbg && typeof pageDbg.expires_at === "number") {
          if (pageDbg.expires_at === 0) {
            pageExpIso = null;
            pageLifetime = "never_expiring";
          } else if (pageDbg.expires_at > 0) {
            pageExpIso = new Date(pageDbg.expires_at * 1000).toISOString();
            pageLifetime = "expiring";
          }
        } else {
          pageExpIso = userExpIso;
          pageLifetime = "unverified";
        }
      }
      upsertOauthToken.run(
        "facebook",
        t.account_key,
        t.channel_slug,
        page.id,
        page.name,
        encryptToken(tokToStore, env.tokenEncryptionKey),
        "",
        pageExpIso,
        scopesStr,
        now
      );
      connected.push({
        provider: "facebook",
        account_key: t.account_key,
        remote_account_id: page.id,
        remote_account_name: page.name,
        expires_at: pageExpIso,
        lifetime: pageLifetime,
      });
    }

    for (const t of matchedIg) {
      const ig = t.linked_page!.instagram_business_account!;
      const candidates: Array<{ token: string; source: string }> = [
        { token: userToken, source: exchangeDiag.ok ? "long_lived_user_token" : "user_token" },
      ];
      if (t.linked_page?.page_access_token && t.linked_page.page_access_token !== userToken) {
        candidates.push({ token: t.linked_page.page_access_token, source: "page_access_token" });
      }

      let verifiedTok: string | null = null;
      let tokenSource = "";
      let verifiedUsername = ig.username || "";
      let lastErr = "";
      for (const cand of candidates) {
        const ver = await verifyInstagramTokenAccess({
          igUserId: ig.id,
          accessToken: cand.token,
          expectedUsername: t.expected_handle,
        });
        if (ver.ok) {
          verifiedTok = cand.token;
          tokenSource = cand.source;
          verifiedUsername = ver.username || verifiedUsername;
          break;
        }
        lastErr = ver.error || "verification_failed";
      }

      if (!verifiedTok) {
        igFailed.push(`${t.account_key} (${t.expected_handle}: ${lastErr || "verification_failed"})`);
        continue;
      }

      let igExpIso: string | null = userExpIso;
      let igLifetime: "never_expiring" | "expiring" | "unverified" =
        info.debug?.expires_at === 0
          ? "never_expiring"
          : typeof info.debug?.expires_at === "number" && info.debug.expires_at > 0
            ? "expiring"
            : "unverified";
      if (process.env.META_APP_ID && process.env.META_APP_SECRET) {
        const igDbg = await debugMetaToken({
          inputToken: verifiedTok,
          appId: process.env.META_APP_ID,
          appSecret: process.env.META_APP_SECRET,
        });
        if (igDbg && typeof igDbg.expires_at === "number") {
          if (igDbg.expires_at === 0) {
            igExpIso = null;
            igLifetime = "never_expiring";
          } else if (igDbg.expires_at > 0) {
            igExpIso = new Date(igDbg.expires_at * 1000).toISOString();
            igLifetime = "expiring";
          }
        }
      }

      const igHandle = `@${(verifiedUsername || t.expected_handle || "curio_nila").replace(/^@/, "")}`;
      upsertOauthToken.run(
        "instagram",
        t.account_key,
        t.channel_slug,
        ig.id,
        igHandle,
        encryptToken(verifiedTok, env.tokenEncryptionKey),
        "",
        igExpIso,
        scopesStr,
        now
      );
      connected.push({
        provider: "instagram",
        account_key: t.account_key,
        remote_account_id: ig.id,
        remote_account_name: igHandle,
        expires_at: igExpIso,
        lifetime: igLifetime,
        token_source: tokenSource,
      });
    }

    appendAudit(db, "owner", "oauth_meta_connected", "meta_hubs", "", {
      connected_count: connected.length,
      accounts: connected.map((c) => `${c.account_key}=${c.remote_account_id}`),
    });

    const missing = [
      ...fbTargets.filter((t) => !t.matched_page).map((t) => `${t.account_key} (${t.brand_name})`),
      ...igTargets
        .filter((t) => !t.linked_page?.instagram_business_account)
        .map((t) => `${t.account_key} (${t.expected_handle})`),
      ...igFailed,
    ];

    return {
      ok: true,
      exchange: exchangeDiag,
      connected,
      missing,
      permissions: info.permissions,
    };
  });

  app.post("/api/oauth/bluesky/connect", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (!env.studioApiSecret || !env.tokenEncryptionKey || env.dryRun) {
      return reply.code(503).send({ error: "Live, password-protected Studio with token encryption is required." });
    }
    const input = z.object({ app_password: z.string().trim().regex(/^[a-z0-9]{4}(?:-[a-z0-9]{4}){3}$/i) }).strict().safeParse(req.body);
    if (!input.success) return reply.code(400).send({ error: "Enter a Bluesky app password, not your account password." });
    const expected = String(configs.channelsFile.shared_hubs.bluesky?.handle || "").trim().toLowerCase().replace(/^@/, "");
    if (!expected.endsWith(".bsky.social")) return reply.code(503).send({ error: "The shared Bluesky handle is not configured." });
    try {
      // Creates a session to verify account identity; no posting or permission changes.
      const response = await fetch(sharedBlueskyEndpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier: expected, password: input.data.app_password }),
      });
      if (!response.ok) return reply.code(response.status === 429 ? 429 : 400)
        .send({ error: "Bluesky could not verify the shared account. Check the app password and try again." });
      const identity = z.object({ handle: z.string(), did: z.string().regex(/^did:(plc|web):[A-Za-z0-9._:%-]+$/) }).safeParse(await response.json());
      if (!identity.success || identity.data.handle.toLowerCase() !== expected) {
        return reply.code(409).send({ error: "The Bluesky session did not match the configured shared account." });
      }
      const encrypted = encryptToken(input.data.app_password, env.tokenEncryptionKey);
      if (!encrypted.startsWith("enc:v1:")) return reply.code(503).send({ error: "Secure storage is unavailable." });
      upsertOauthToken.run("bluesky", "hub:bluesky", null, identity.data.did, expected, encrypted, "", "", "verified_app_password", new Date().toISOString());
      return { ok: true, handle: expected };
    } catch {
      return reply.code(502).send({ error: "The shared Bluesky account could not be verified or saved. No post was sent." });
    }
  });

  app.post("/api/oauth/threads/connect", async (req, reply) => {
    const body = z
      .object({
        access_token: z.string().min(10),
        verify_only: z.boolean().default(false),
        expected_username: z.string().default("curio3dlab"),
        expires_in_seconds: z.number().int().positive().default(60 * 86400),
      })
      .parse(req.body);

    const info = await inspectThreadsAccessToken({
      accessToken: body.access_token,
      expectedUsername: body.expected_username,
    });
    if (!info.ok || !info.id) {
      return reply.code(400).send({ error: info.error || "Threads verification failed" });
    }
    if (!info.matched_expected_username) {
      return reply.code(400).send({
        error: `Threads handle mismatch: authorized @${info.username || "unknown"}, expected @${body.expected_username.replace(/^@/, "")}`,
        remote_account_id: info.id,
        remote_account_name: info.username ? `@${info.username}` : "",
      });
    }

    const normHandle = `@${(info.username || body.expected_username).replace(/^@/, "")}`;
    if (body.verify_only) {
      return {
        ok: true,
        verify_only: true,
        account_key: "hub:threads",
        remote_account_id: info.id,
        remote_account_name: normHandle,
        publishing_limit: info.publishing_limit,
      };
    }

    const expIso = new Date(Date.now() + body.expires_in_seconds * 1000).toISOString();
    const scopes = info.publishing_limit?.checked ? "threads_basic,threads_content_publish" : "threads_basic";
    upsertOauthToken.run(
      "threads",
      "hub:threads",
      null,
      info.id,
      normHandle,
      encryptToken(body.access_token.trim(), env.tokenEncryptionKey),
      "",
      expIso,
      scopes,
      new Date().toISOString()
    );

    appendAudit(db, "owner", "oauth_threads_connected", "hub:threads", "", {
      remote_account_id: info.id,
      remote_account_name: normHandle,
      expires_at: expIso,
    });

    return {
      ok: true,
      verify_only: false,
      account_key: "hub:threads",
      remote_account_id: info.id,
      remote_account_name: normHandle,
      expires_at: expIso,
      scopes,
      publishing_limit: info.publishing_limit,
    };
  });

  const googleStates = new Map<string, { slug: string; expires: number }>();
  app.get("/api/oauth/google/url", async (req, reply) => {
    if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
      return reply.code(400).send({ error: "Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in environment first" });
    }
    const { channel_slug } = req.query as { channel_slug?: string };
    const slug = channel_slug || "curionila-main";
    if (!Object.hasOwn(configs.channelsFile.channels, slug)) {
      return reply.code(400).send({ error: "Unknown channel" });
    }
    for (const [key, entry] of googleStates) {
      if (entry.expires <= Date.now()) googleStates.delete(key);
    }
    const nonce = randomBytes(32).toString("hex");
    googleStates.set(nonce, { slug, expires: Date.now() + 10 * 60 * 1000 });
    const oauth2 = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      `${env.publicBaseUrl}/api/oauth/google/callback`
    );
    const url = oauth2.generateAuthUrl({
      access_type: "offline",
      prompt: "consent",
      state: nonce,
      scope: [
        "https://www.googleapis.com/auth/youtube.upload",
        "https://www.googleapis.com/auth/youtube.force-ssl",
        "https://www.googleapis.com/auth/yt-analytics.readonly",
        "https://www.googleapis.com/auth/youtube.readonly",
      ],
    });
    return { url };
  });

  app.get("/api/oauth/google/callback", async (req, reply) => {
    const { code, state } = req.query as { code?: string; state?: string };
    const pending = state ? googleStates.get(state) : undefined;
    if (state) googleStates.delete(state);
    if (!pending || pending.expires <= Date.now()) {
      return reply.code(400).send({ error: "Invalid or expired OAuth state. Start Connect YouTube again." });
    }
    if (!code || !process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
      return reply.code(400).send({ error: "Missing OAuth code or Google credentials" });
    }
    const oauth2 = new google.auth.OAuth2(
      process.env.GOOGLE_CLIENT_ID,
      process.env.GOOGLE_CLIENT_SECRET,
      `${env.publicBaseUrl}/api/oauth/google/callback`
    );
    const { tokens } = await oauth2.getToken(code);
    const slug = pending.slug;
    oauth2.setCredentials(tokens);
    const result = await google.youtube({ version: "v3", auth: oauth2 }).channels.list({ part: ["snippet"], mine: true });
    const channel = result.data.items?.[0];
    const expected = configs.channelsFile.channels[slug];
    const normalizeHandle = (value: string) => value.trim().replace(/^@/, "").toLowerCase();
    let matches = expected.youtube_channel_id
      ? channel?.id === expected.youtube_channel_id
      : normalizeHandle(channel?.snippet?.customUrl || "") === normalizeHandle(expected.youtube_handle || "");
    if (!matches && !expected.youtube_channel_id && expected.youtube_handle) {
      const canonical = await google.youtube({ version: "v3", auth: oauth2 }).channels.list({
        part: ["id"], forHandle: expected.youtube_handle,
      });
      matches = Boolean(channel?.id) && canonical.data.items?.[0]?.id === channel?.id;
    }
    if (!channel?.id || !matches) {
      return reply.code(400).send({
        error: `Wrong YouTube channel. Select ${expected.youtube_handle} for ${expected.brand_name}.`,
        received_channel: { id: channel?.id || null, title: channel?.snippet?.title || null, handle: channel?.snippet?.customUrl || null },
        expected_channel: { id: expected.youtube_channel_id || null, handle: expected.youtube_handle },
      });
    }
    const duplicate = db.prepare("SELECT account_key FROM oauth_tokens WHERE provider = 'youtube' AND remote_account_id = ? AND account_key <> ?").get(channel.id, `${slug}:youtube`);
    if (duplicate) return reply.code(400).send({ error: "This YouTube channel is already connected to another studio channel" });
    const expIso = new Date(tokens.expiry_date || Date.now() + 3600 * 1000).toISOString();
    db.prepare(
      `INSERT INTO oauth_tokens (provider, account_key, channel_slug, access_token_enc, refresh_token_enc, expires_at, status, updated_at)
       VALUES ('youtube', ?, ?, ?, ?, ?, 'connected', ?)
       ON CONFLICT(provider, account_key) DO UPDATE SET
         access_token_enc = excluded.access_token_enc,
         refresh_token_enc = COALESCE(NULLIF(excluded.refresh_token_enc, ''), oauth_tokens.refresh_token_enc),
         expires_at = excluded.expires_at,
         status = 'connected',
         updated_at = excluded.updated_at`
    ).run(
      `${slug}:youtube`,
      slug,
      encryptToken(tokens.access_token || "", env.tokenEncryptionKey),
      encryptToken(tokens.refresh_token || "", env.tokenEncryptionKey),
      expIso,
      new Date().toISOString()
    );
    db.prepare("UPDATE oauth_tokens SET remote_account_id = ?, remote_account_name = ?, last_error = NULL WHERE provider = 'youtube' AND account_key = ?")
      .run(channel.id, channel.snippet?.title || expected.brand_name, `${slug}:youtube`);
    return reply.redirect("/#channels");
  });

  app.post("/api/oauth/check", async () => {
    return checkAndRefreshTokens(db, {
      encryptionKey: env.tokenEncryptionKey,
      webhookUrl: env.alertWebhookUrl,
      dryRun: env.dryRun,
    });
  });

  app.get("/api/jobs", async (req) => {
    const { status, channel_slug } = req.query as { status?: string; channel_slug?: string };
    const clauses: string[] = [];
    const args: any[] = [];
    if (status) {
      clauses.push("j.status = ?");
      args.push(status);
    }
    if (channel_slug) {
      clauses.push("j.channel_slug = ?");
      args.push(channel_slug);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db
      .prepare(
        `SELECT j.*, c.brand_name, c.approval_mode, c.human_verify_first_n, c.verified_published_count
         FROM jobs j JOIN channels c ON c.slug = j.channel_slug
         ${where}
         ORDER BY j.id DESC LIMIT 100`
      )
      .all(...args) as Array<any>;

    return rows.map((r) => {
      const posts = db.prepare(`SELECT * FROM scheduled_posts WHERE job_id = ? ORDER BY publish_at ASC`).all(r.id);
      return {
        ...r,
        qa_passed: Boolean(r.qa_passed),
        contains_realistic_ai: Boolean(r.contains_realistic_ai),
        hashtags: JSON.parse(r.hashtags_json || "[]"),
        sources: JSON.parse(r.sources_json || "[]"),
        qa_sheets: JSON.parse(r.qa_sheets_json || "{}"),
        facebook_scrubbed_preview: sanitizeForFacebook(
          r.caption || "",
          configs.policy.caption_rules.facebook_forbidden_internal_terms
        ),
        scheduled_posts: posts,
      };
    });
  });

  app.post("/api/jobs", async (req, reply) => {
    const parsed = JobInputSchema.parse(req.body);
    try {
      const out = registerAndEvaluateJob(db, configs, parsed, {
        alertWebhookUrl: env.alertWebhookUrl,
        dryRun: env.dryRun,
      });
      return reply.code(201).send(out);
    } catch (err: any) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.post("/api/jobs/:id/approve", async (req, reply) => {
    const jobId = Number((req.params as { id: string }).id);
    const body = z
      .object({
        actor: z.string().default("owner"),
        publish_at: z.string().optional(),
      })
      .parse(req.body || {});
    try {
      return approveJobManually(db, configs, {
        jobId,
        actor: body.actor,
        publishAt: body.publish_at ? new Date(body.publish_at) : undefined,
        dryRun: env.dryRun,
      });
    } catch (err: any) {
      return reply.code(400).send({ error: err.message });
    }
  });

  app.post("/api/jobs/:id/reject", async (req, reply) => {
    const jobId = Number((req.params as { id: string }).id);
    const body = z
      .object({
        actor: z.string().default("owner"),
        reason: z.string().default("Rejected during manual verification"),
      })
      .parse(req.body || {});
    try {
      return rejectJob(db, jobId, body.actor, body.reason);
    } catch (err: any) {
      return reply.code(404).send({ error: err.message });
    }
  });

  app.get("/api/calendar", async () => {
    return db
      .prepare(
        `SELECT sp.*, j.title, j.format, j.language, j.video_url, j.cover_url, c.brand_name
         FROM scheduled_posts sp
         JOIN jobs j ON j.id = sp.job_id
         JOIN channels c ON c.slug = sp.channel_slug
         ORDER BY CASE WHEN sp.state IN ('queued', 'publishing', 'manual_tiktok') THEN 0 WHEN sp.state='failed' THEN 1 ELSE 2 END,
           CASE WHEN sp.state IN ('queued', 'publishing', 'manual_tiktok') THEN sp.publish_at END ASC, sp.publish_at DESC, sp.id DESC LIMIT 200`
      )
      .all();
  });

  app.post("/api/calendar/validate", async (req) => {
    const body = z
      .object({
        channel_slug: z.string(),
        title: z.string(),
        language: z.string().default("es"),
        format: z.enum(["short", "long"]).default("short"),
        publish_at: z.string(),
        is_breaking_trend: z.boolean().optional(),
      })
      .parse(req.body);
    return validateSlot(db, configs, {
      channelSlug: body.channel_slug,
      title: body.title,
      language: body.language,
      format: body.format,
      publishAt: new Date(body.publish_at),
      isBreakingTrend: body.is_breaking_trend,
    });
  });

  app.get("/api/calendar/next-slot", async (req) => {
    const q = req.query as { channel_slug: string; title?: string; language?: string; format?: "short" | "long" };
    const slot = findNextLegalSlot(db, configs, {
      channelSlug: q.channel_slug,
      title: q.title || "Curiosity preview question?",
      language: q.language || "es",
      format: q.format || "short",
      afterDate: new Date(Date.now() + 2.1 * 3600000),
    });
    return { next_slot_utc: slot.toISOString() };
  });

  app.get("/api/tiktok/queue", async () => {
    return db
      .prepare(
        `SELECT sp.*, j.title, j.caption, j.video_url, j.cover_url, j.hashtags_json, j.disclosure, c.brand_name
         FROM scheduled_posts sp
         JOIN jobs j ON j.id = sp.job_id
         JOIN channels c ON c.slug = sp.channel_slug
         WHERE sp.platform = 'tiktok'
         ORDER BY sp.publish_at ASC`
      )
      .all();
  });

  app.post("/api/tiktok/:postId/mark-done", async (req) => {
    const postId = Number((req.params as { postId: string }).postId);
    const body = z.object({ live_url: z.string().optional() }).parse(req.body || {});
    db.prepare(
      `UPDATE scheduled_posts SET state = 'published', live_url = ?, updated_at = ? WHERE id = ? AND platform = 'tiktok'`
    ).run(body.live_url || null, new Date().toISOString(), postId);
    return { ok: true };
  });

  app.get("/api/experiments", async () => {
    return {
      experiments: evaluateExperiments(db, configs),
      scoreboard: computeSeriesScoreboard(db),
      log: db.prepare(`SELECT * FROM experiments_log ORDER BY id DESC LIMIT 100`).all(),
    };
  });

  app.get("/api/growth", async () => {
    return {
      collab_alerts: collaborationSuggestions(db, configs),
      scorecards: channelGrowthScorecards(db, configs),
      youtube_analytics: youtubeAnalyticsStatus(db),
      youtube_owner_analytics: youtubeOwnerAnalytics(db, configs),
      longform_candidates: findLongformCandidates(db),
      trend_ideas: db.prepare(`SELECT * FROM trend_ideas WHERE status <> 'archived' ORDER BY id DESC LIMIT 120`).all(),
      audit_tail: db.prepare(`SELECT * FROM approval_audit ORDER BY id DESC LIMIT 50`).all(),
    };
  });

  app.post("/api/analytics/collect-youtube", async (_req, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!env.studioApiSecret) return reply.code(503).send({ error: "Lock Studio before collecting YouTube analytics" });
    return scanYouTubeAnalytics(true);
  });

  app.post("/api/analytics/snapshot", async (req) => {
    const body = z
      .object({
        channel_slug: z.string(),
        content_id: z.string(),
        platform: z.string().default("youtube"),
        age_hours: z.number().default(24),
        views: z.number().int().default(0),
        likes: z.number().int().default(0),
        comments: z.number().int().default(0),
        subs_gained: z.number().int().nonnegative().optional(),
        avg_pct_viewed: z.number().nonnegative().optional(),
        stayed_to_watch: z.number().nonnegative().optional(),
      })
      .parse(req.body);
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO analytics_snapshots (channel_slug, content_id, platform, age_hours, views, likes, comments, subs_gained, avg_pct_viewed, stayed_to_watch, captured_at, source, metric_flags)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', ?)`
    ).run(
      body.channel_slug,
      body.content_id,
      body.platform,
      body.age_hours,
      body.views,
      body.likes,
      body.comments,
      body.subs_gained ?? 0,
      body.avg_pct_viewed ?? 0,
      body.stayed_to_watch ?? 0,
      now,
      (body.subs_gained === undefined ? 0 : 1) | (body.avg_pct_viewed === undefined ? 0 : 2) | (body.stayed_to_watch === undefined ? 0 : 4)
    );
    if (body.platform === "youtube" && Math.abs(body.age_hours - 48) <= 4) {
      const subsPer1k = body.views > 0 && body.subs_gained !== undefined ? Number(((body.subs_gained / body.views) * 1000).toFixed(2)) : null;
      db.prepare(
        `UPDATE experiments_log SET views_48h = ?, avg_pct_viewed = ?, stayed_to_watch = ?, subs_gained = ?, subs_per_1k = ?, updated_at = ?
         WHERE content_id = ? AND channel_slug = ?`
      ).run(body.views, body.avg_pct_viewed ?? null, body.stayed_to_watch ?? null, body.subs_gained ?? null, subsPer1k, now, body.content_id, body.channel_slug);
    }
    const newAlerts = evaluateCollaborations(db, configs);
    return { ok: true, new_collab_alerts: newAlerts };
  });

  app.post("/api/growth/collabs/:id/done", async (req) => {
    const id = Number((req.params as { id: string }).id);
    db.prepare(`UPDATE collab_alerts SET status = 'done' WHERE id = ?`).run(id);
    return { ok: true };
  });

  app.get("/api/polls", async () => {
    const rows = db.prepare(`SELECT * FROM poll_packs ORDER BY id DESC LIMIT 50`).all() as Array<any>;
    return rows.map((r) => ({
      ...r,
      options: JSON.parse(r.options_json),
      card_image_urls: JSON.parse(r.card_image_urls_json),
      threads_api_payload: JSON.parse(r.threads_api_payload_json),
    }));
  });

  app.post("/api/polls", async (req, reply) => {
    const body = z
      .object({
        channel_slug: z.string(),
        language: z.string().default("es"),
        question: z.string(),
        options: z.array(z.object({ label: z.string(), subtitle: z.string().optional() })).min(2).max(4),
        card_image_urls: z.array(z.string()),
        social_visual_url: z.string().nullable().optional(),
        youtube_community_copy: z.string(),
        threads_api_payload: z.record(z.any()),
      })
      .parse(req.body);
    const res = db
      .prepare(
        `INSERT INTO poll_packs (channel_slug, language, question, options_json, card_image_urls_json, social_visual_url, youtube_community_copy, threads_api_payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        body.channel_slug,
        body.language,
        body.question,
        JSON.stringify(body.options),
        JSON.stringify(body.card_image_urls),
        body.social_visual_url || null,
        body.youtube_community_copy,
        JSON.stringify(body.threads_api_payload),
        new Date().toISOString()
      );
    return reply.code(201).send(db.prepare(`SELECT * FROM poll_packs WHERE id = ?`).get(Number(res.lastInsertRowid)));
  });

  app.post("/api/polls/:id/publish-threads", async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const row = db.prepare(`SELECT * FROM poll_packs WHERE id = ?`).get(id) as any;
    if (!row) return reply.code(404).send({ error: "Poll not found" });
    if (row.threads_published_at || row.threads_post_id || row.threads_live_url) {
      return { ok: true, already_published: true, threads_live_url: row.threads_live_url, threads_published_at: row.threads_published_at };
    }
    if (env.dryRun) return { ok: true, dry_run: true };
    if (getGlobalPause(db)) return reply.code(409).send({ error: "Publishing is paused" });
    if (row.threads_attempted_at) return reply.code(409).send({ error: "Check Threads for the result of the earlier attempt before retrying" });
    const payload = JSON.parse(row.threads_api_payload_json);
    const tok = db
      .prepare(
        `SELECT access_token_enc, remote_account_id FROM oauth_tokens WHERE provider = 'threads' AND status IN ('connected', 'expiring_soon') LIMIT 1`
      )
      .get() as { access_token_enc?: string; remote_account_id?: string } | undefined;

    const decryptedToken = tok?.access_token_enc ? decryptToken(tok.access_token_enc, env.tokenEncryptionKey) : undefined;
    const threadsUserId =
      tok?.remote_account_id || configs.channelsFile.shared_hubs.threads?.threads_user_id || "";

    if (!decryptedToken || !threadsUserId) return reply.code(400).send({ error: "Connect Threads before publishing" });
    const attempt = db.prepare(`UPDATE poll_packs SET threads_attempted_at=?
      WHERE id=? AND threads_attempted_at IS NULL AND threads_published_at IS NULL
      AND COALESCE(threads_post_id,'')='' AND COALESCE(threads_live_url,'')=''`)
      .run(new Date().toISOString(), id);
    if (!attempt.changes) return reply.code(409).send({ error: "This poll already has a publication attempt" });
    const pub = await publishThreadsPost({
      threadsUserId,
      caption: payload.text,
      pollAttachment: payload.poll_attachment,
      accessToken: decryptedToken,
      dryRun: env.dryRun,
      jobIdStr: `poll_${id}`,
    });
    if (!pub.ok) return reply.code(409).send({ error: "Threads did not confirm publication. Check Threads before retrying." });
    const nowIso = new Date().toISOString();
    db.prepare(`UPDATE poll_packs SET threads_post_id = ?, threads_live_url = ?, threads_published_at = ? WHERE id = ?`).run(
      pub.remotePostId || null,
      pub.liveUrl || null,
      nowIso,
      id
    );
    return { ok: true, threads_live_url: pub.liveUrl, threads_published_at: nowIso };
  });

  app.post("/api/polls/:id/mark-youtube", async (req) => {
    const id = Number((req.params as { id: string }).id);
    const nowIso = new Date().toISOString();
    db.prepare(`UPDATE poll_packs SET youtube_marked_posted = 1, youtube_posted_at = ? WHERE id = ?`).run(nowIso, id);
    return { ok: true, youtube_posted_at: nowIso };
  });

  app.get("/api/comments", async (req) => {
    const filters = z.object({
      channel: z.string().max(100).optional(),
      review: z.enum(["all", "new", "reviewed"]).optional(),
      page: z.coerce.number().int().min(1).max(10000).optional(),
    }).parse(req.query);
    const clauses: string[] = [];
    const params: string[] = [];
    if (filters.channel) {
      clauses.push("channel_slug = ?");
      params.push(filters.channel);
    }
    if (filters.review === "new") clauses.push("reviewed_at IS NULL");
    if (filters.review === "reviewed") clauses.push("reviewed_at IS NOT NULL");
    const where = clauses.length ? "WHERE " + clauses.join(" AND ") : "";
    if (!filters.page) return db.prepare(`SELECT * FROM comments_inbox ${where} ORDER BY created_at DESC, id DESC LIMIT 100`).all(...params);
    const perPage = 30;
    const rows = db.prepare(`SELECT * FROM comments_inbox ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, perPage + 1, (filters.page - 1) * perPage);
    return { rows: rows.slice(0, perPage), has_more: rows.length > perPage, youtube_sync: readYouTubeCommentSyncStatus(db) };
  });

  app.patch("/api/comments/:id/review", async (req, reply) => {
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const { reviewed } = z.object({ reviewed: z.boolean() }).parse(req.body);
    const saved = db.prepare("UPDATE comments_inbox SET reviewed_at = ? WHERE id = ?")
      .run(reviewed ? new Date().toISOString() : null, id);
    if (!saved.changes) return reply.code(404).send({ error: "Comment not found" });
    return { ok: true, reviewed };
  });


  const syncYouTubeComments = createYouTubeCommentSync(db, configs, env);
  app.post("/api/comments/sync-youtube", async (_req, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (!env.studioApiSecret) return reply.code(503).send({ error: "Lock Studio before syncing comments" });
    return syncYouTubeComments();
  });

  app.post("/api/comments", async (req, reply) => {
    const body = z
      .object({
        channel_slug: z.string(),
        platform: z.string().default("youtube"),
        remote_comment_id: z.string(),
        video_content_id: z.string().optional(),
        author: z.string().default("viewer"),
        text: z.string(),
        is_topic_request: z.boolean().optional(),
      })
      .parse(req.body);
    const isReq = body.is_topic_request ?? /\?|haz|sobre|video|explain|por qué|why/i.test(body.text);
    const res = db
      .prepare(
        `INSERT OR IGNORE INTO comments_inbox (channel_slug, platform, remote_comment_id, video_content_id, author, text, is_topic_request, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        body.channel_slug,
        body.platform,
        body.remote_comment_id,
        body.video_content_id || null,
        body.author,
        body.text,
        isReq ? 1 : 0,
        new Date().toISOString()
      );
    return reply.code(201).send({ id: Number(res.lastInsertRowid), is_topic_request: isReq });
  });

  app.post("/api/comments/:id/promote", async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const c = db.prepare(`SELECT * FROM comments_inbox WHERE id = ?`).get(id) as any;
    if (!c) return reply.code(404).send({ error: "Comment not found" });
    const now = new Date().toISOString();
    const ch = configs.channelsFile.channels[c.channel_slug];
    db.prepare(
      `INSERT INTO trend_ideas (channel_slug, series, language, idea, source_note, status, created_at, updated_at)
       VALUES (?, '', ?, ?, ?, 'todo', ?, ?)`
    ).run(c.channel_slug, ch?.language || "es", c.text.slice(0, 140), `Comment from ${c.author}`, now, now);
    db.prepare(`UPDATE comments_inbox SET promoted_to_sprint = 1 WHERE id = ?`).run(id);
    return { ok: true };
  });

  app.post("/api/comments/:id/reply", async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    const body = z.object({ reply_text: z.string().min(1) }).parse(req.body);
    const c = db.prepare(`SELECT * FROM comments_inbox WHERE id = ?`).get(id) as any;
    if (!c) return reply.code(404).send({ error: "Comment not found" });
    db.prepare(`UPDATE comments_inbox SET reply_text = ?, replied_at = ? WHERE id = ?`).run(
      body.reply_text,
      new Date().toISOString(),
      id
    );
    return { ok: true };
  });

  app.get("/api/trends", async () => {
    return db.prepare(`SELECT * FROM trend_ideas WHERE status <> 'archived' ORDER BY id DESC LIMIT 120`).all();
  });

  app.post("/api/trends/:id/archive", async (req, reply) => {
    if (!env.studioApiSecret) return reply.code(503).send({ error: "Lock Studio before removing an idea" });
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const result = db.prepare(`UPDATE trend_ideas SET status='archived', updated_at=?
      WHERE id=? AND status='todo' AND COALESCE(job_content_id, '')=''`).run(new Date().toISOString(), id);
    if (!result.changes) return reply.code(409).send({ error: "Only unscheduled ideas marked todo can be removed" });
    return { ok: true };
  });


  app.post("/api/trends", async (req, reply) => {
    const body = z
      .object({
        channel_slug: z.string(),
        series: z.string().default(""),
        language: z.string().default("es"),
        idea: z.string().min(3),
        source_note: z.string().default("Trend Radar"),
      })
      .parse(req.body);
    if (!Object.hasOwn(configs.channelsFile.channels, body.channel_slug)) return reply.code(400).send({ error: "Unknown channel" });
    const now = new Date().toISOString();
    const res = db
      .prepare(
        `INSERT INTO trend_ideas (channel_slug, series, language, idea, source_note, status, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, 'todo', ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM trend_ideas WHERE channel_slug=? AND lower(trim(idea))=lower(trim(?)) AND status<>'archived')`
      )
      .run(body.channel_slug, body.series, body.language, body.idea, body.source_note, now, now, body.channel_slug, body.idea);
    if (!res.changes) return reply.code(409).send({ error: "This idea is already saved for this channel" });
    return reply.code(201).send(db.prepare(`SELECT * FROM trend_ideas WHERE id = ?`).get(Number(res.lastInsertRowid)));
  });

  app.post("/api/worker/tick", async () => {
    return runQueueTick(db, configs, {
      mediaDir: env.mediaDir,
      dryRun: env.dryRun,
      tokenEncryptionKey: env.tokenEncryptionKey,
      alertWebhookUrl: env.alertWebhookUrl,
    });
  });

  const handleCronTick = async () => {
    const analytics = env.studioApiSecret && !env.dryRun ? scanYouTubeAnalytics().catch(() => null) : Promise.resolve(null);
    const queue = await runQueueTick(
      db,
      configs,
      {
        mediaDir: env.mediaDir,
        dryRun: env.dryRun,
        tokenEncryptionKey: env.tokenEncryptionKey,
        alertWebhookUrl: env.alertWebhookUrl,
      },
      { maxPostsPerTick: 2 }
    );
    await runBlueskyShares().catch(() => app.log.warn("Native Bluesky share scan failed"));
    const oauth = await checkAndRefreshTokens(db, {
      encryptionKey: env.tokenEncryptionKey,
      webhookUrl: env.alertWebhookUrl,
      dryRun: env.dryRun,
    });
    const r2_cleanup = await runDailyR2CleanupIfDue(db, configs, env, {
      storageClient: options.r2StorageClient,
    });
    return { ok: true, queue, oauth, r2_cleanup, youtube_analytics: await analytics, now: new Date().toISOString() };
  };

  app.get("/api/cron/tick", handleCronTick);
  app.post("/api/cron/tick", handleCronTick);

  app.get("/api/storage/r2-cleanup/status", async (req, reply) => {
    const q = (req.query || {}) as { live?: string };
    const wantLive = q.live === "1" || q.live === "true";
    if (wantLive) {
      try {
        await runR2Cleanup(db, configs, env, {
          execute: false,
          confirmPermanentDelete: false,
          storageClient: options.r2StorageClient,
        });
      } catch (err: any) {
        const name = typeof err?.name === "string" && err.name ? `${err.name}: ` : "";
        const rawMsg = typeof err?.message === "string" ? err.message : String(err || "Unknown error");
        const safeMsg = `${name}${rawMsg}`.replace(/\s+/g, " ").slice(0, 200);
        return reply.code(502).send({ error: `R2 live preview failed: ${safeMsg}` });
      }
    }
    return getR2CleanupStatus(db, env);
  });

  app.post("/api/storage/r2-cleanup/preview", async (_req, reply) => {
    try {
      return await runR2Cleanup(db, configs, env, {
        execute: false,
        confirmPermanentDelete: false,
        storageClient: options.r2StorageClient,
      });
    } catch (err: any) {
      const name = typeof err?.name === "string" && err.name ? `${err.name}: ` : "";
      const rawMsg = typeof err?.message === "string" ? err.message : String(err || "Unknown error");
      const safeMsg = `${name}${rawMsg}`.replace(/\s+/g, " ").slice(0, 200);
      return reply.code(502).send({ error: `R2 live preview failed: ${safeMsg}` });
    }
  });

  app.post("/api/storage/r2-cleanup/execute", async (req, reply) => {
    const body = z
      .object({
        confirm_permanent_delete: z.boolean().default(false),
      })
      .parse(req.body || {});

    if (env.dryRun || env.r2CleanupMode !== "delete" || body.confirm_permanent_delete !== true) {
      return reply.code(403).send({
        error:
          "Permanent R2 deletion is disabled (requires DRY_RUN=false, R2_CLEANUP_MODE=delete, and confirm_permanent_delete=true).",
        mode: env.r2CleanupMode,
        dry_run: env.dryRun,
      });
    }

    const res = await runR2Cleanup(db, configs, env, {
      execute: true,
      confirmPermanentDelete: true,
      storageClient: options.r2StorageClient,
    });
    if (!res.executed && res.blocked_reason) {
      return reply.code(403).send({ error: res.blocked_reason, ...res });
    }
    return res;
  });
  return runBlueskyShares;
}
