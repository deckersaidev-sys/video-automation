import { DeleteObjectsCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { AppConfigs, EnvConfig, resolveDestinationAccountKey } from "../config.js";
import { AppDb } from "../db/database.js";
import { appendAudit } from "./approvalRamp.js";
import { sendAlert } from "./oauthMonitor.js";

export interface R2FreeTierBudget {
  storage_free_limit_bytes: number;
  storage_warn_bytes: number;
  storage_hard_cap_bytes: number;
  current_bytes: number;
  current_pct_of_free_tier: number;
  remaining_before_hard_cap_bytes: number;
  status: "ok" | "warning" | "hard_cap_reached";
  reclaimable_bytes: number;
  projected_after_cleanup_bytes: number;
}

export interface R2ObjectMeta {
  key: string;
  size: number;
  lastModified: string | null;
}

export interface R2StorageClient {
  listObjects(): Promise<R2ObjectMeta[]>;
  deleteObjects(keys: string[]): Promise<{ deleted: string[]; errors: Array<{ key: string; message: string }> }>;
}

export interface R2EligibleObject {
  key: string;
  size_bytes: number | null;
  last_modified: string | null;
  final_confirmed_at: string;
  job_content_ids: string[];
  poll_ids: number[];
}

export interface R2CleanupPlan {
  bucket: string;
  mode: "preview" | "delete";
  dry_run: boolean;
  retention_days: number;
  now: string;
  cutoff_iso: string;
  r2_configured: boolean;
  r2_live_listed: boolean;
  total_bucket_objects: number;
  total_bucket_bytes: number;
  eligible_count: number;
  eligible_total_bytes: number;
  eligible_total_mb: number;
  eligible_objects: R2EligibleObject[];
  preserved_summary: {
    active_or_recent: number;
    source_asset: number;
    unrelated: number;
    untracked: number;
  };
  preserved_samples: {
    active_or_recent: Array<{ key: string; reason: string }>;
    source_asset: string[];
    unrelated: string[];
    untracked: string[];
  };
  free_tier_budget: R2FreeTierBudget;
}

export interface R2CleanupRunResult {
  executed: boolean;
  mode: "preview" | "delete";
  dry_run: boolean;
  deleted_count: number;
  deleted_bytes: number;
  deleted_keys: string[];
  delete_errors: Array<{ key: string; message: string }>;
  blocked_reason?: string;
  plan: R2CleanupPlan;
}

export interface R2DailyCronResult {
  ran: boolean;
  skipped: boolean;
  reason?: string;
  last_run_day: string;
  result?: R2CleanupRunResult;
}

export function createR2StorageClient(env: EnvConfig): R2StorageClient | null {
  if (!env.r2EndpointUrl || !env.r2BucketName || !env.r2AccessKeyId || !env.r2SecretAccessKey) {
    return null;
  }
  const s3 = new S3Client({
    region: "auto",
    endpoint: env.r2EndpointUrl,
    credentials: {
      accessKeyId: env.r2AccessKeyId,
      secretAccessKey: env.r2SecretAccessKey,
    },
  });
  const bucket = env.r2BucketName;

  return {
    async listObjects(): Promise<R2ObjectMeta[]> {
      const items: R2ObjectMeta[] = [];
      let continuationToken: string | undefined;
      do {
        const resp = await s3.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            ContinuationToken: continuationToken,
            MaxKeys: 1000,
          })
        );
        for (const obj of resp.Contents || []) {
          if (!obj.Key) continue;
          items.push({
            key: obj.Key,
            size: Number(obj.Size || 0),
            lastModified: obj.LastModified ? obj.LastModified.toISOString() : null,
          });
        }
        continuationToken = resp.IsTruncated ? resp.NextContinuationToken : undefined;
      } while (continuationToken);
      return items;
    },

    async deleteObjects(keys: string[]): Promise<{ deleted: string[]; errors: Array<{ key: string; message: string }> }> {
      const deleted: string[] = [];
      const errors: Array<{ key: string; message: string }> = [];
      for (let i = 0; i < keys.length; i += 500) {
        const chunk = keys.slice(i, i + 500);
        if (chunk.length === 0) continue;
        const resp = await s3.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: {
              Objects: chunk.map((Key) => ({ Key })),
              Quiet: false,
            },
          })
        );
        for (const d of resp.Deleted || []) {
          if (d.Key) deleted.push(d.Key);
        }
        for (const e of resp.Errors || []) {
          if (e.Key) errors.push({ key: e.Key, message: e.Message || e.Code || "Delete error" });
        }
      }
      return { deleted, errors };
    },
  };
}

export function buildAllowedR2Bases(env: EnvConfig): string[] {
  const bases = new Set<string>();
  if (env.r2PublicBaseUrl) bases.add(env.r2PublicBaseUrl.replace(/\/+$/, ""));
  for (const legacy of env.r2LegacyPublicBaseUrls || []) {
    if (legacy) bases.add(legacy.replace(/\/+$/, ""));
  }
  if (env.r2EndpointUrl && env.r2BucketName) {
    bases.add(`${env.r2EndpointUrl.replace(/\/+$/, "")}/${env.r2BucketName}`);
  }
  return Array.from(bases);
}

export function extractStudioR2Key(url: string | null | undefined, allowedBases: string[]): string | null {
  if (!url || typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed.startsWith("https://")) return null;
  const noQuery = trimmed.split(/[?#]/)[0];

  let matchedKey: string | null = null;
  for (const base of allowedBases) {
    const normBase = base.replace(/\/+$/, "");
    if (!normBase) continue;
    if (noQuery.startsWith(`${normBase}/`)) {
      matchedKey = noQuery.slice(normBase.length + 1);
      break;
    }
  }
  if (!matchedKey) return null;

  const normalized = matchedKey.replace(/^\/+/, "");
  if (!normalized || normalized.includes("\\") || normalized.split("/").some((s) => s === ".." || s === ".")) {
    return null;
  }
  return normalized;
}

export function classifyStudioKey(key: string, policy: any): { allowed: boolean; category?: "source_asset" | "unrelated"; reason?: string } {
  if (!key || key.startsWith("/") || key.endsWith("/") || key.includes("//") || key.includes("\\")) {
    return { allowed: false, category: "unrelated", reason: "invalid_key_shape" };
  }
  const segs = key.split("/");
  if (segs.some((s) => !s || s === "." || s === "..")) {
    return { allowed: false, category: "unrelated", reason: "unsafe_path_segment" };
  }

  const protectedSegs: string[] = (policy?.r2_cleanup?.protected_path_segments as string[] | undefined) || [
    "/art/",
    "/sources/",
    "/originals/",
    "/raw/",
    "/scripts/",
    "/master/",
    "/audio_tmp/",
  ];
  const padded = `/${key.toLowerCase()}/`;
  for (const pSeg of protectedSegs) {
    if (padded.includes(pSeg.toLowerCase())) {
      return { allowed: false, category: "source_asset", reason: `protected_segment:${pSeg}` };
    }
  }

  const allowedPrefixes: string[] = (policy?.r2_cleanup?.allowed_key_prefixes as string[] | undefined) || [
    "jobs/",
    "polls/",
  ];
  const hasAllowedPrefix = allowedPrefixes.some((pfx) => key.startsWith(pfx));
  if (!hasAllowedPrefix || segs.length < 2) {
    return { allowed: false, category: "unrelated", reason: "outside_studio_media_prefixes" };
  }

  return { allowed: true };
}

export function isConfirmedLivePost(post: {
  state: string;
  platform: string;
  live_url?: string | null;
  remote_post_id?: string | null;
}): boolean {
  if (post.state !== "published") return false;
  if (!post.live_url || !post.live_url.startsWith("https://")) return false;
  const dryPat = /(^|\/)(ig_|fb_|th_|bsky_)?dry_/i;
  if (dryPat.test(post.live_url)) return false;
  if (post.remote_post_id && /^(ig_|fb_|th_|bsky_)?dry_/i.test(post.remote_post_id.trim())) return false;
  return true;
}

function collectJobKeys(job: any, allowedBases: string[]): string[] {
  const urls: Array<string | null | undefined> = [job.video_url, job.cover_url, job.thumb_b_url];
  try {
    const sheets = JSON.parse(job.qa_sheets_json || "{}");
    if (sheets && typeof sheets === "object") {
      for (const v of Object.values(sheets)) {
        if (typeof v === "string") urls.push(v);
      }
    }
  } catch {
    // ignore malformed json
  }
  const keys = new Set<string>();
  for (const u of urls) {
    const k = extractStudioR2Key(u, allowedBases);
    if (k) keys.add(k);
  }
  return Array.from(keys);
}

function collectPollKeys(poll: any, allowedBases: string[]): string[] {
  const urls: Array<string | null | undefined> = [poll.social_visual_url];
  try {
    const cards = JSON.parse(poll.card_image_urls_json || "[]");
    if (Array.isArray(cards)) {
      for (const u of cards) {
        if (typeof u === "string") urls.push(u);
      }
    }
  } catch {
    // ignore malformed json
  }
  const keys = new Set<string>();
  for (const u of urls) {
    const k = extractStudioR2Key(u, allowedBases);
    if (k) keys.add(k);
  }
  return Array.from(keys);
}

interface KeyRefTrack {
  blocked: boolean;
  blockReason?: string;
  finalConfirmedMs: number;
  jobContentIds: Set<string>;
  pollIds: Set<number>;
}

export async function evaluateR2CleanupPlan(
  db: AppDb,
  configs: AppConfigs,
  env: EnvConfig,
  options: { now?: Date; storageClient?: R2StorageClient | null } = {}
): Promise<R2CleanupPlan> {
  const now = options.now || new Date();
  const nowMs = now.getTime();
  const policyRetention = Number(configs.policy?.r2_cleanup?.retention_days_after_final_success || 7);
  const retentionDays = Math.max(7, env.r2CleanupRetentionDays || 7, Number.isFinite(policyRetention) ? policyRetention : 7);
  const retentionMs = retentionDays * 86400 * 1000;
  const cutoffIso = new Date(nowMs - retentionMs).toISOString();

  const allowedBases = buildAllowedR2Bases(env);
  const keyRefs = new Map<string, KeyRefTrack>();

  const recordRef = (
    key: string,
    params: { blocked: boolean; reason?: string; finalConfirmedMs: number; jobContentId?: string; pollId?: number }
  ) => {
    let entry = keyRefs.get(key);
    if (!entry) {
      entry = {
        blocked: false,
        finalConfirmedMs: 0,
        jobContentIds: new Set(),
        pollIds: new Set(),
      };
      keyRefs.set(key, entry);
    }
    if (params.jobContentId) entry.jobContentIds.add(params.jobContentId);
    if (typeof params.pollId === "number") entry.pollIds.add(params.pollId);
    if (params.blocked) {
      entry.blocked = true;
      if (!entry.blockReason && params.reason) entry.blockReason = params.reason;
    } else if (params.finalConfirmedMs > entry.finalConfirmedMs) {
      entry.finalConfirmedMs = params.finalConfirmedMs;
    }
  };

  // 1. Evaluate all jobs + scheduled_posts
  const allJobs = db.prepare(`SELECT * FROM jobs`).all() as Array<any>;
  const postsByJob = new Map<number, Array<any>>();
  const allPosts = db.prepare(`SELECT * FROM scheduled_posts`).all() as Array<any>;
  for (const sp of allPosts) {
    const arr = postsByJob.get(sp.job_id) || [];
    arr.push(sp);
    postsByJob.set(sp.job_id, arr);
  }

  const connectedKeys = new Set(
    (
      db.prepare(`SELECT account_key FROM oauth_tokens WHERE status = 'connected'`).all() as Array<{
        account_key: string;
      }>
    ).map((r) => r.account_key)
  );

  for (const job of allJobs) {
    const keys = collectJobKeys(job, allowedBases);
    if (keys.length === 0) continue;

    const posts = postsByJob.get(job.id) || [];
    let blocked = false;
    let reason: string | undefined;
    let finalConfirmedMs = 0;

    if (job.status !== "published") {
      blocked = true;
      reason = `job_status:${job.status}`;
    } else if (posts.length === 0) {
      blocked = true;
      reason = "no_scheduled_posts";
    } else {
      const chCfg = configs.channelsFile.channels[job.channel_slug];
      const requiredPlatforms = Object.entries(chCfg?.destinations || {})
        .filter(([plat, dest]) => {
          if (plat === "youtube") return true;
          if (dest.short_only && job.format !== "short") return false;
          const accountKey = resolveDestinationAccountKey(job.channel_slug, plat, dest);
          return connectedKeys.has(accountKey);
        })
        .map(([plat]) => plat);
      if (!requiredPlatforms.includes("youtube")) {
        requiredPlatforms.unshift("youtube");
      }
      const postByPlatform = new Map<string, Array<any>>();

      for (const sp of posts) {
        const list = postByPlatform.get(sp.platform) || [];
        list.push(sp);
        postByPlatform.set(sp.platform, list);

        if (!isConfirmedLivePost(sp)) {
          blocked = true;
          reason = `unconfirmed_post:${sp.platform}:${sp.state}`;
          break;
        }
        const ts = Date.parse(sp.updated_at || sp.created_at || "");
        if (!Number.isFinite(ts)) {
          blocked = true;
          reason = `missing_confirmed_timestamp:${sp.platform}`;
          break;
        }
        if (ts > finalConfirmedMs) finalConfirmedMs = ts;
      }

      if (!blocked) {
        for (const plat of requiredPlatforms) {
          const matched = (postByPlatform.get(plat) || []).some((p) => isConfirmedLivePost(p));
          if (!matched) {
            blocked = true;
            reason = `missing_intended_destination:${plat}`;
            break;
          }
        }
      }

      if (!blocked) {
        const jobTs = Date.parse(job.updated_at || job.created_at || "");
        if (Number.isFinite(jobTs) && jobTs > finalConfirmedMs) {
          finalConfirmedMs = jobTs;
        }
        if (finalConfirmedMs <= 0 || nowMs - finalConfirmedMs < retentionMs) {
          blocked = true;
          reason = "within_7d_retention_window";
        }
      }
    }

    for (const k of keys) {
      recordRef(k, {
        blocked,
        reason,
        finalConfirmedMs,
        jobContentId: job.content_id,
      });
    }
  }

  // 2. Evaluate all poll_packs
  const allPolls = db.prepare(`SELECT * FROM poll_packs`).all() as Array<any>;
  for (const poll of allPolls) {
    const keys = collectPollKeys(poll, allowedBases);
    if (keys.length === 0) continue;

    let blocked = false;
    let reason: string | undefined;
    let finalConfirmedMs = 0;

    const ytDone = Number(poll.youtube_marked_posted) === 1;
    const ytTs = Date.parse(poll.youtube_posted_at || "");
    const thConfirmed = isConfirmedLivePost({
      state: "published",
      platform: "threads",
      live_url: poll.threads_live_url,
      remote_post_id: poll.threads_post_id,
    });
    const thTs = Date.parse(poll.threads_published_at || "");

    if (!ytDone || !Number.isFinite(ytTs)) {
      blocked = true;
      reason = "poll_youtube_unconfirmed";
    } else if (!thConfirmed || !Number.isFinite(thTs)) {
      blocked = true;
      reason = "poll_threads_unconfirmed";
    } else {
      finalConfirmedMs = Math.max(ytTs, thTs);
      if (nowMs - finalConfirmedMs < retentionMs) {
        blocked = true;
        reason = "poll_within_7d_retention_window";
      }
    }

    for (const k of keys) {
      recordRef(k, {
        blocked,
        reason,
        finalConfirmedMs,
        pollId: Number(poll.id),
      });
    }
  }

  // 3. Reconcile against live R2 bucket objects when configured
  const client = options.storageClient !== undefined ? options.storageClient : createR2StorageClient(env);
  const eligibleObjects: R2EligibleObject[] = [];
  const preservedSummary = {
    active_or_recent: 0,
    source_asset: 0,
    unrelated: 0,
    untracked: 0,
  };
  const preservedSamples: R2CleanupPlan["preserved_samples"] = {
    active_or_recent: [],
    source_asset: [],
    unrelated: [],
    untracked: [],
  };

  let totalBucketObjects = 0;
  let totalBucketBytes = 0;
  let eligibleTotalBytes = 0;
  let r2LiveListed = false;

  if (client) {
    const objects = await client.listObjects();
    r2LiveListed = true;
    totalBucketObjects = objects.length;

    for (const obj of objects) {
      totalBucketBytes += obj.size;
      const cls = classifyStudioKey(obj.key, configs.policy);
      if (!cls.allowed) {
        if (cls.category === "source_asset") {
          preservedSummary.source_asset++;
          if (preservedSamples.source_asset.length < 25) preservedSamples.source_asset.push(obj.key);
        } else {
          preservedSummary.unrelated++;
          if (preservedSamples.unrelated.length < 25) preservedSamples.unrelated.push(obj.key);
        }
        continue;
      }

      const ref = keyRefs.get(obj.key);
      if (!ref) {
        preservedSummary.untracked++;
        if (preservedSamples.untracked.length < 25) preservedSamples.untracked.push(obj.key);
        continue;
      }

      if (ref.blocked) {
        preservedSummary.active_or_recent++;
        if (preservedSamples.active_or_recent.length < 25) {
          preservedSamples.active_or_recent.push({ key: obj.key, reason: ref.blockReason || "blocked" });
        }
        continue;
      }

      eligibleTotalBytes += obj.size;
      eligibleObjects.push({
        key: obj.key,
        size_bytes: obj.size,
        last_modified: obj.lastModified,
        final_confirmed_at: new Date(ref.finalConfirmedMs).toISOString(),
        job_content_ids: Array.from(ref.jobContentIds),
        poll_ids: Array.from(ref.pollIds),
      });
    }
  } else {
    // DB-only candidate plan when R2 credentials are not present on this runtime
    for (const [key, ref] of keyRefs.entries()) {
      const cls = classifyStudioKey(key, configs.policy);
      if (!cls.allowed) {
        if (cls.category === "source_asset") preservedSummary.source_asset++;
        else preservedSummary.unrelated++;
        continue;
      }
      if (ref.blocked) {
        preservedSummary.active_or_recent++;
        if (preservedSamples.active_or_recent.length < 25) {
          preservedSamples.active_or_recent.push({ key, reason: ref.blockReason || "blocked" });
        }
        continue;
      }
      eligibleObjects.push({
        key,
        size_bytes: null,
        last_modified: null,
        final_confirmed_at: new Date(ref.finalConfirmedMs).toISOString(),
        job_content_ids: Array.from(ref.jobContentIds),
        poll_ids: Array.from(ref.pollIds),
      });
    }
  }

  const storageFreeLimitBytes = env.r2FreeLimitBytes || 10_000_000_000;
  const storageHardCapBytes = Math.min(
    Math.max(1_000_000, env.r2HardCapStorageBytes || 8_500_000_000),
    9_000_000_000
  );
  const storageWarnBytes = Math.min(
    Math.max(1_000_000, env.r2WarnStorageBytes || 7_000_000_000),
    storageHardCapBytes
  );
  const currentPctOfFreeTier = Number(((totalBucketBytes / storageFreeLimitBytes) * 100).toFixed(4));
  const remainingBeforeHardCapBytes = Math.max(0, storageHardCapBytes - totalBucketBytes);
  const budgetStatus: R2FreeTierBudget["status"] =
    totalBucketBytes >= storageHardCapBytes
      ? "hard_cap_reached"
      : totalBucketBytes >= storageWarnBytes
        ? "warning"
        : "ok";
  const projectedAfterCleanupBytes = Math.max(0, totalBucketBytes - eligibleTotalBytes);

  return {
    bucket: env.r2BucketName,
    mode: env.r2CleanupMode,
    dry_run: env.dryRun,
    retention_days: retentionDays,
    now: now.toISOString(),
    cutoff_iso: cutoffIso,
    r2_configured: Boolean(client),
    r2_live_listed: r2LiveListed,
    total_bucket_objects: totalBucketObjects,
    total_bucket_bytes: totalBucketBytes,
    eligible_count: eligibleObjects.length,
    eligible_total_bytes: eligibleTotalBytes,
    eligible_total_mb: Number((eligibleTotalBytes / (1024 * 1024)).toFixed(3)),
    eligible_objects: eligibleObjects,
    preserved_summary: preservedSummary,
    preserved_samples: preservedSamples,
    free_tier_budget: {
      storage_free_limit_bytes: storageFreeLimitBytes,
      storage_warn_bytes: storageWarnBytes,
      storage_hard_cap_bytes: storageHardCapBytes,
      current_bytes: totalBucketBytes,
      current_pct_of_free_tier: currentPctOfFreeTier,
      remaining_before_hard_cap_bytes: remainingBeforeHardCapBytes,
      status: budgetStatus,
      reclaimable_bytes: eligibleTotalBytes,
      projected_after_cleanup_bytes: projectedAfterCleanupBytes,
    },
  };
}

function saveSetting(db: AppDb, key: string, value: string, nowIso: string): void {
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(key, value, nowIso);
}

export async function runR2Cleanup(
  db: AppDb,
  configs: AppConfigs,
  env: EnvConfig,
  options: {
    now?: Date;
    execute?: boolean;
    confirmPermanentDelete?: boolean;
    storageClient?: R2StorageClient | null;
  } = {}
): Promise<R2CleanupRunResult> {
  const client = options.storageClient !== undefined ? options.storageClient : createR2StorageClient(env);
  const plan = await evaluateR2CleanupPlan(db, configs, env, {
    now: options.now,
    storageClient: client,
  });

  const wantExecute = options.execute === true;
  let executed = false;
  let blockedReason: string | undefined;
  let deletedKeys: string[] = [];
  let deletedBytes = 0;
  let deleteErrors: Array<{ key: string; message: string }> = [];

  if (wantExecute) {
    if (env.dryRun) {
      blockedReason = "Blocked: DRY_RUN=true enforces preview-only mode";
    } else if (env.r2CleanupMode !== "delete") {
      blockedReason = "Blocked: R2_CLEANUP_MODE=preview prevents permanent deletion";
    } else if (options.confirmPermanentDelete !== true) {
      blockedReason = "Blocked: confirm_permanent_delete=true required";
    } else if (!client || !plan.r2_live_listed) {
      blockedReason = "Blocked: R2 storage credentials not configured";
    } else if (plan.eligible_objects.length > 0) {
      const sizeMap = new Map(plan.eligible_objects.map((o) => [o.key, Number(o.size_bytes || 0)]));
      const res = await client.deleteObjects(plan.eligible_objects.map((o) => o.key));
      deletedKeys = res.deleted;
      deleteErrors = res.errors;
      deletedBytes = deletedKeys.reduce((acc, k) => acc + (sizeMap.get(k) || 0), 0);
      executed = true;
    } else {
      executed = true;
    }
  }

  const nowIso = (options.now || new Date()).toISOString();
  const result: R2CleanupRunResult = {
    executed,
    mode: env.r2CleanupMode,
    dry_run: env.dryRun,
    deleted_count: deletedKeys.length,
    deleted_bytes: deletedBytes,
    deleted_keys: deletedKeys,
    delete_errors: deleteErrors,
    blocked_reason: blockedReason,
    plan,
  };

  saveSetting(db, "r2_cleanup_last_run_at", nowIso, nowIso);
  saveSetting(db, "r2_cleanup_last_report_json", JSON.stringify(result), nowIso);

  appendAudit(
    db,
    "r2_cleanup",
    executed ? "r2_cleanup_deleted" : "r2_cleanup_preview",
    plan.bucket,
    "",
    {
      mode: env.r2CleanupMode,
      dry_run: env.dryRun,
      r2_live_listed: plan.r2_live_listed,
      eligible_count: plan.eligible_count,
      eligible_total_bytes: plan.eligible_total_bytes,
      deleted_count: deletedKeys.length,
      deleted_bytes: deletedBytes,
      preserved_summary: plan.preserved_summary,
      free_tier_budget_status: plan.free_tier_budget.status,
      blocked_reason: blockedReason || null,
    }
  );

  if (plan.free_tier_budget.status !== "ok" && env.alertWebhookUrl) {
    const isHardCap = plan.free_tier_budget.status === "hard_cap_reached";
    const title = `R2 Free-Tier ${isHardCap ? "HARD CAP REACHED" : "Storage Warning"}`;
    const currentGb = (plan.free_tier_budget.current_bytes / 1e9).toFixed(3);
    const limitGb = (plan.free_tier_budget.storage_free_limit_bytes / 1e9).toFixed(2);
    const hardCapGb = (plan.free_tier_budget.storage_hard_cap_bytes / 1e9).toFixed(2);
    const msg =
      `Bucket '${plan.bucket}' is at ${currentGb} GB / ${limitGb} GB free tier ` +
      `(hard cap ${hardCapGb} GB, mode=${plan.mode}, reclaimable=${plan.eligible_total_mb} MB).`;
    try {
      await sendAlert(env.alertWebhookUrl, title, msg);
    } catch {
      // Never block cleanup reporting on webhook transport failures
    }
  }

  return result;
}

export async function runDailyR2CleanupIfDue(
  db: AppDb,
  configs: AppConfigs,
  env: EnvConfig,
  options: { now?: Date; storageClient?: R2StorageClient | null } = {}
): Promise<R2DailyCronResult> {
  const now = options.now || new Date();
  const todayUtc = now.toISOString().slice(0, 10);

  const row = db
    .prepare(`SELECT value FROM app_settings WHERE key = 'r2_cleanup_last_run_day'`)
    .get() as { value: string } | undefined;

  if (row?.value === todayUtc) {
    return {
      ran: false,
      skipped: true,
      reason: "already_ran_today",
      last_run_day: todayUtc,
    };
  }

  const shouldDelete = env.r2CleanupMode === "delete" && !env.dryRun;
  const result = await runR2Cleanup(db, configs, env, {
    now,
    execute: shouldDelete,
    confirmPermanentDelete: shouldDelete,
    storageClient: options.storageClient,
  });

  saveSetting(db, "r2_cleanup_last_run_day", todayUtc, now.toISOString());

  return {
    ran: true,
    skipped: false,
    last_run_day: todayUtc,
    result,
  };
}

export function getR2CleanupStatus(db: AppDb, env: EnvConfig) {
  const getVal = (k: string) =>
    (db.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(k) as { value: string } | undefined)?.value || null;
  let lastReport: any = null;
  const raw = getVal("r2_cleanup_last_report_json");
  if (raw) {
    try {
      lastReport = JSON.parse(raw);
    } catch {
      lastReport = null;
    }
  }
  return {
    bucket: env.r2BucketName,
    mode: env.r2CleanupMode,
    dry_run: env.dryRun,
    retention_days: Math.max(7, env.r2CleanupRetentionDays),
    r2_configured: Boolean(env.r2EndpointUrl && env.r2BucketName && env.r2AccessKeyId && env.r2SecretAccessKey),
    free_tier_limits: {
      storage_free_limit_bytes: env.r2FreeLimitBytes,
      storage_warn_bytes: env.r2WarnStorageBytes,
      storage_hard_cap_bytes: env.r2HardCapStorageBytes,
    },
    last_run_day: getVal("r2_cleanup_last_run_day"),
    last_run_at: getVal("r2_cleanup_last_run_at"),
    last_report: lastReport,
  };
}
