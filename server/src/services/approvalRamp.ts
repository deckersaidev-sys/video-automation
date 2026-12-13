import { AppConfigs, ChannelConfig, resolveDestinationAccountKey } from "../config.js";
import { AppDb, getGlobalPause } from "../db/database.js";
import { assignExperiment, logExperimentEntry } from "./experimentEngine.js";
import { sendAlert } from "./oauthMonitor.js";
import { findNextLegalSlot, validateSlot } from "./slotGuard.js";

export interface JobSubmissionInput {
  content_id: string;
  channel_slug: string;
  format?: "short" | "long";
  language?: string;
  title: string;
  caption?: string;
  chapters?: string | null;
  hashtags?: string[];
  sources?: string[];
  disclosure?: string;
  contains_realistic_ai?: boolean;
  style_family?: string;
  cta_variant?: string;
  hook_preset?: string;
  experiment_id?: string | null;
  experiment_arm?: string | null;
  video_url: string;
  cover_url?: string | null;
  thumb_b_url?: string | null;
  qa_sheets?: Record<string, string>;
  video_sha256: string;
  script_sha256: string;
  qa_passed: boolean;
  duration_seconds?: number;
  parent_longform_job_id?: string | null;
  is_breaking_trend?: boolean;
}

export interface ChannelDbRow {
  slug: string;
  brand_name: string;
  approval_mode: "ramp" | "manual" | "auto";
  human_verify_first_n: number;
  verified_published_count: number;
  paused: number;
}

export function appendAudit(
  db: AppDb,
  actor: string,
  action: string,
  contentId: string,
  videoSha256 = "",
  details: Record<string, unknown> = {}
): void {
  db.prepare(
    `INSERT INTO approval_audit (created_at, actor, action, content_id, video_sha256, details_json)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(new Date().toISOString(), actor, action, contentId, videoSha256, JSON.stringify(details));
}

function nextTikTokDaySlot(db: AppDb, baseUtc: Date): string {
  for (let d = 0; d < 45; d++) {
    const dt = new Date(Date.UTC(baseUtc.getUTCFullYear(), baseUtc.getUTCMonth(), baseUtc.getUTCDate() + d, 18, 35, 0));
    if (dt.getTime() < baseUtc.getTime()) continue;
    const datePrefix = dt.toISOString().slice(0, 10);
    const countRow = db
      .prepare(
        `SELECT COUNT(*) as c FROM scheduled_posts
         WHERE platform = 'tiktok' AND state != 'failed' AND substr(publish_at, 1, 10) = ?`
      )
      .get(datePrefix) as { c: number };
    if (countRow.c < 1) {
      return dt.toISOString();
    }
  }
  return new Date(baseUtc.getTime() + 86400000).toISOString();
}

export function scheduleJobDestinations(
  db: AppDb,
  configs: AppConfigs,
  params: {
    jobId: number;
    contentId: string;
    channelSlug: string;
    publishAt: Date;
    format?: "short" | "long";
    skipDisconnectedMirrors?: boolean;
  }
): Array<{ platform: string; publish_at: string; state: string }> {
  const ch: ChannelConfig = configs.channelsFile.channels[params.channelSlug];
  const format = params.format || ch.default_format || "short";
  const skipDisconnected = Boolean(params.skipDisconnectedMirrors);
  const now = new Date().toISOString();
  const created: Array<{ platform: string; publish_at: string; state: string }> = [];
  const staggerRange: [number, number] = configs.policy.scheduling.mirror_stagger_minutes || [15, 45];

  const insertPost = db.prepare(`
    INSERT INTO scheduled_posts (
      job_id, content_id, channel_slug, platform, integration_key, publish_at, state, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const getTokenStatus = db.prepare(`SELECT status FROM oauth_tokens WHERE account_key = ?`);

  let mirrorIdx = 0;
  for (const [platform, dest] of Object.entries(ch.destinations)) {
    if (dest.short_only && format !== "short") {
      continue;
    }
    const integrationKey = resolveDestinationAccountKey(ch.slug, platform, dest);
    if (skipDisconnected && platform !== "youtube" && platform !== "tiktok") {
      const tokRow = getTokenStatus.get(integrationKey) as { status?: string } | undefined;
      const bskyEnvReady =
        platform === "bluesky" && Boolean(process.env.BLUESKY_HANDLE && process.env.BLUESKY_APP_PASSWORD);
      if (tokRow?.status !== "connected" && !bskyEnvReady) {
        continue;
      }
    }

    if (platform === "youtube") {
      const iso = params.publishAt.toISOString();
      insertPost.run(params.jobId, params.contentId, ch.slug, "youtube", integrationKey, iso, "queued", now, now);
      created.push({ platform: "youtube", publish_at: iso, state: "queued" });
    } else if (platform === "tiktok") {
      const ttIso = nextTikTokDaySlot(db, params.publishAt);
      insertPost.run(params.jobId, params.contentId, ch.slug, "tiktok", integrationKey, ttIso, "manual_tiktok", now, now);
      created.push({ platform: "tiktok", publish_at: ttIso, state: "manual_tiktok" });
    } else {
      const offsetMin = staggerRange[0] + mirrorIdx * 10;
      const mirrorIso = new Date(params.publishAt.getTime() + Math.min(offsetMin, staggerRange[1]) * 60000).toISOString();
      insertPost.run(params.jobId, params.contentId, ch.slug, platform, integrationKey, mirrorIso, "queued", now, now);
      created.push({ platform, publish_at: mirrorIso, state: "queued" });
      mirrorIdx++;
    }
  }
  return created;
}

export function registerAndEvaluateJob(
  db: AppDb,
  configs: AppConfigs,
  input: JobSubmissionInput,
  options: { now?: Date; alertWebhookUrl?: string; dryRun?: boolean } = {}
): { job: any; scheduled: any[]; mode: "auto_scheduled" | "pending_review"; reason: string } {
  const chConfig = configs.channelsFile.channels[input.channel_slug];
  if (!chConfig) {
    throw new Error(`Unknown channel_slug: ${input.channel_slug}`);
  }
  const chRow = db
    .prepare(`SELECT * FROM channels WHERE slug = ?`)
    .get(input.channel_slug) as ChannelDbRow | undefined;
  if (!chRow) throw new Error(`Channel missing from DB: ${input.channel_slug}`);

  const now = options.now || new Date();
  const nowIso = now.toISOString();
  const format = input.format || chConfig.default_format;
  const language = input.language || chConfig.language;
  const styleFamily = input.style_family || chConfig.style_archetype;
  const hookPreset = input.hook_preset || chConfig.hook_preset;

  const exp = input.experiment_id
    ? { experimentId: input.experiment_id, arm: input.experiment_arm || "A" }
    : assignExperiment(db, {
        channelSlug: input.channel_slug,
        format,
        styleFamily,
        publishAt: now,
      });

  const insertJob = db.prepare(`
    INSERT INTO jobs (
      content_id, channel_slug, format, language, title, caption, chapters,
      hashtags_json, sources_json, disclosure, contains_realistic_ai, style_family,
      cta_variant, hook_preset, experiment_id, experiment_arm, video_url, cover_url,
      thumb_b_url, qa_sheets_json, video_sha256, script_sha256, qa_passed,
      duration_seconds, parent_longform_job_id, is_breaking_trend, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const globalPaused = getGlobalPause(db);
  const rampComplete =
    chRow.approval_mode === "auto" ||
    (chRow.approval_mode === "ramp" && chRow.verified_published_count >= chRow.human_verify_first_n);

  const canAutoSchedule =
    !globalPaused &&
    !chRow.paused &&
    chRow.approval_mode !== "manual" &&
    rampComplete &&
    input.qa_passed &&
    !input.contains_realistic_ai;

  let mode: "auto_scheduled" | "pending_review" = "pending_review";
  let reason = "";

  if (globalPaused) reason = "Global pause is active";
  else if (chRow.paused) reason = `Channel ${chRow.brand_name} is paused`;
  else if (!input.qa_passed) reason = "Technical QA did not pass";
  else if (input.contains_realistic_ai) reason = "Realistic AI hold requires manual synthetic-flag check";
  else if (!rampComplete)
    reason = `Verification ramp: ${chRow.verified_published_count}/${chRow.human_verify_first_n} verified`;
  else {
    mode = "auto_scheduled";
    reason = `Auto-scheduled (${chRow.verified_published_count}/${chRow.human_verify_first_n} verified)`;
  }

  let publishAt: Date | null = null;
  if (mode === "auto_scheduled") {
    try {
      const leadMs =
        (input.is_breaking_trend
          ? configs.policy.scheduling.breaking_trend_lead_time_hours
          : configs.policy.scheduling.normal_lead_time_hours) * 3600000;
      const earliest = new Date(now.getTime() + leadMs + 60000);
      publishAt = findNextLegalSlot(db, configs, {
        channelSlug: input.channel_slug,
        title: input.title,
        language,
        format,
        afterDate: earliest,
        isBreakingTrend: Boolean(input.is_breaking_trend),
      });
    } catch (err: any) {
      mode = "pending_review";
      reason = `Slot guard deferred auto-schedule: ${err.message}`;
    }
  }

  const res = insertJob.run(
    input.content_id,
    input.channel_slug,
    format,
    language,
    input.title,
    input.caption || "",
    input.chapters || null,
    JSON.stringify(input.hashtags || []),
    JSON.stringify(input.sources || []),
    input.disclosure || "",
    input.contains_realistic_ai ? 1 : 0,
    styleFamily,
    input.cta_variant || "",
    hookPreset,
    exp.experimentId,
    exp.arm,
    input.video_url,
    input.cover_url || null,
    input.thumb_b_url || null,
    JSON.stringify(input.qa_sheets || {}),
    input.video_sha256,
    input.script_sha256,
    input.qa_passed ? 1 : 0,
    input.duration_seconds || 0,
    input.parent_longform_job_id || null,
    input.is_breaking_trend ? 1 : 0,
    mode,
    nowIso,
    nowIso
  );

  const jobId = Number(res.lastInsertRowid);
  let scheduled: any[] = [];

  if (mode === "auto_scheduled" && publishAt) {
    scheduled = scheduleJobDestinations(db, configs, {
      jobId,
      contentId: input.content_id,
      channelSlug: input.channel_slug,
      publishAt,
      format,
      skipDisconnectedMirrors: options.dryRun === false,
    });
    if (exp.experimentId && exp.arm) {
      logExperimentEntry(db, {
        experimentId: exp.experimentId,
        arm: exp.arm,
        jobId,
        contentId: input.content_id,
        channelSlug: input.channel_slug,
        title: input.title,
        publishedAt: publishAt.toISOString(),
      });
    }
    appendAudit(db, "system", "auto_scheduled", input.content_id, input.video_sha256, {
      publish_at: publishAt.toISOString(),
      experiment: exp,
      reason,
    });
  } else {
    appendAudit(db, "system", "queued_for_verify", input.content_id, input.video_sha256, { reason });
    if (options.alertWebhookUrl) {
      void sendAlert(
        options.alertWebhookUrl,
        `Verify needed (${chRow.brand_name})`,
        `${input.title} — ${reason}`
      );
    }
  }

  const job = db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(jobId);
  return { job, scheduled, mode, reason };
}

export function approveJobManually(
  db: AppDb,
  configs: AppConfigs,
  params: {
    jobId: number;
    actor: string;
    publishAt?: Date;
    now?: Date;
    skipLeadTimeCheck?: boolean;
    dryRun?: boolean;
  }
): { job: any; scheduled: any[]; warnings: string[] } {
  const job = db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(params.jobId) as any;
  if (!job) throw new Error(`Job ${params.jobId} not found`);
  if (!job.qa_passed) throw new Error(`Job ${job.content_id} failed technical QA; cannot approve`);

  const now = params.now || new Date();
  const targetAt =
    params.publishAt ||
    findNextLegalSlot(db, configs, {
      channelSlug: job.channel_slug,
      title: job.title,
      language: job.language,
      format: job.format,
      afterDate: new Date(now.getTime() + (job.is_breaking_trend ? 0.6 : 2.1) * 3600000),
      isBreakingTrend: Boolean(job.is_breaking_trend),
      ignoreJobId: job.id,
    });

  const guard = validateSlot(db, configs, {
    channelSlug: job.channel_slug,
    title: job.title,
    language: job.language,
    format: job.format,
    publishAt: targetAt,
    isBreakingTrend: Boolean(job.is_breaking_trend),
    styleFamily: job.style_family,
    ctaVariant: job.cta_variant,
    ignoreJobId: job.id,
    now,
    skipLeadTimeCheck: params.skipLeadTimeCheck,
  });

  if (!guard.ok) {
    throw new Error(`Slot guard blocked approval: ${guard.errors.join("; ")}`);
  }

  db.prepare(`UPDATE jobs SET status = 'scheduled', updated_at = ? WHERE id = ?`).run(
    now.toISOString(),
    job.id
  );
  // Clear prior queued posts if re-approving
  db.prepare(`DELETE FROM scheduled_posts WHERE job_id = ? AND state IN ('queued', 'manual_tiktok')`).run(job.id);

  const scheduled = scheduleJobDestinations(db, configs, {
    jobId: job.id,
    contentId: job.content_id,
    channelSlug: job.channel_slug,
    publishAt: targetAt,
    format: job.format,
    skipDisconnectedMirrors: params.dryRun === false,
  });

  if (job.experiment_id && job.experiment_arm) {
    const existingExp = db
      .prepare(`SELECT id FROM experiments_log WHERE job_id = ?`)
      .get(job.id);
    if (!existingExp) {
      logExperimentEntry(db, {
        experimentId: job.experiment_id,
        arm: job.experiment_arm,
        jobId: job.id,
        contentId: job.content_id,
        channelSlug: job.channel_slug,
        title: job.title,
        publishedAt: targetAt.toISOString(),
      });
    }
  }

  appendAudit(db, params.actor, "manual_approved", job.content_id, job.video_sha256, {
    publish_at: targetAt.toISOString(),
    warnings: guard.warnings,
  });

  const updated = db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(job.id);
  return { job: updated, scheduled, warnings: guard.warnings };
}

export function rejectJob(db: AppDb, jobId: number, actor: string, reason: string): any {
  const job = db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(jobId) as any;
  if (!job) throw new Error(`Job ${jobId} not found`);
  db.prepare(`UPDATE jobs SET status = 'rejected', rejection_reason = ?, updated_at = ? WHERE id = ?`).run(
    reason,
    new Date().toISOString(),
    jobId
  );
  db.prepare(`DELETE FROM scheduled_posts WHERE job_id = ? AND state IN ('queued', 'manual_tiktok')`).run(jobId);
  appendAudit(db, actor, "rejected", job.content_id, job.video_sha256, { reason });
  return db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(jobId);
}
