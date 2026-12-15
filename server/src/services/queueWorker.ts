import { AppConfigs } from "../config.js";
import { AppDb, getGlobalPause } from "../db/database.js";
import { appendAudit } from "./approvalRamp.js";
import { formatForMirror } from "./captionSanitizer.js";
import { decryptToken, sendAlert } from "./oauthMonitor.js";
import { publishToBluesky } from "./publishers/bluesky.js";
import { publishFacebookReel, publishInstagramReel, publishThreadsPost } from "./publishers/meta.js";
import { postYouTubeFirstComment, publishToYouTube, PublishResult } from "./publishers/youtube.js";
import { findNextLegalSlot } from "./slotGuard.js";

export interface WorkerTickSummary {
  paused: boolean;
  rescheduledAntiBurst: number;
  publishedCount: number;
  failedCount: number;
  deferredMirrors: number;
  previewDueCount?: number;
}

function extractDebateQuestion(caption: string): string {
  const lines = caption
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const qLine = [...lines].reverse().find((l) => l.includes("?") && !l.toLowerCase().startsWith("source"));
  return qLine || "";
}

function getTokenForKey(db: AppDb, key: string, encryptionKey: string): { access?: string; refresh?: string; remoteAccountId?: string; verifiedBluesky?: boolean } {
  const row = db
    .prepare(`SELECT access_token_enc, refresh_token_enc, remote_account_id, scopes, status FROM oauth_tokens WHERE account_key = ?`)
    .get(key) as { access_token_enc: string; refresh_token_enc: string; remote_account_id?: string; scopes?: string; status?: string } | undefined;
  if (!row) return {};
  return {
    access: row.access_token_enc ? decryptToken(row.access_token_enc, encryptionKey) : undefined,
    refresh: row.refresh_token_enc ? decryptToken(row.refresh_token_enc, encryptionKey) : undefined,
    remoteAccountId: row.remote_account_id || undefined,
    verifiedBluesky: row.scopes === "verified_app_password" && row.status === "connected" && Boolean(row.remote_account_id && row.access_token_enc?.startsWith("enc:v1:")),
  };
}

export async function runQueueTick(
  db: AppDb,
  configs: AppConfigs,
  env: { mediaDir: string; dryRun: boolean; tokenEncryptionKey: string; alertWebhookUrl: string },
  options: { now?: Date; maxPostsPerTick?: number } = {}
): Promise<WorkerTickSummary> {
  if (getGlobalPause(db)) {
    return { paused: true, rescheduledAntiBurst: 0, publishedCount: 0, failedCount: 0, deferredMirrors: 0 };
  }

  const now = options.now || new Date();
  const thresholdMin = Number(configs.policy.scheduling.overdue_catchup_threshold_minutes || 90);
  if (env.dryRun) {
    const row = db.prepare("SELECT COUNT(*) AS n FROM scheduled_posts WHERE state='queued' AND publish_at<=?")
      .get(now.toISOString()) as { n: number };
    return { paused: false, previewDueCount: row.n, rescheduledAntiBurst: 0, publishedCount: 0, failedCount: 0, deferredMirrors: 0 };
  }
  const overdueCutoff = new Date(now.getTime() - thresholdMin * 60000).toISOString();

  // 1. Anti-burst overdue catch-up rescheduling: never dump multiple stale YT posts in 1 minute
  const overdueYt = db
    .prepare(
      `SELECT sp.*, j.title, j.language, j.format, j.is_breaking_trend, j.video_sha256
       FROM scheduled_posts sp
       JOIN jobs j ON j.id = sp.job_id
       WHERE sp.platform = 'youtube' AND sp.state = 'queued' AND sp.publish_at < ?
       ORDER BY sp.publish_at ASC`
    )
    .all(overdueCutoff) as Array<any>;

  let rescheduledAntiBurst = 0;
  for (const row of overdueYt) {
    const newSlot = findNextLegalSlot(db, configs, {
      channelSlug: row.channel_slug,
      title: row.title,
      language: row.language,
      format: row.format,
      afterDate: new Date(now.getTime() + 2.1 * 3600000),
      isBreakingTrend: Boolean(row.is_breaking_trend),
      ignoreJobId: row.job_id,
    });
    const newIso = newSlot.toISOString();
    db.prepare(`UPDATE scheduled_posts SET publish_at = ?, updated_at = ? WHERE id = ?`).run(
      newIso,
      now.toISOString(),
      row.id
    );
    // Also shift queued mirror posts on the same job cleanly after the new YT slot
    const mirrors = db
      .prepare(`SELECT id FROM scheduled_posts WHERE job_id = ? AND platform != 'youtube' AND state = 'queued'`)
      .all(row.job_id) as Array<{ id: number }>;
    mirrors.forEach((m, idx) => {
      const mIso = new Date(newSlot.getTime() + (20 + idx * 10) * 60000).toISOString();
      db.prepare(`UPDATE scheduled_posts SET publish_at = ?, updated_at = ? WHERE id = ?`).run(
        mIso,
        now.toISOString(),
        m.id
      );
    });
    appendAudit(db, "queue_worker", "anti_burst_rescheduled", row.content_id, row.video_sha256, {
      old_at: row.publish_at,
      new_at: newIso,
    });
    rescheduledAntiBurst++;
  }

  // 2. Process due queued posts
  const due = db
    .prepare(
      `SELECT sp.*, j.title, j.caption, j.chapters, j.hashtags_json, j.sources_json, j.disclosure,
              j.contains_realistic_ai, j.video_url, j.cover_url, j.video_sha256, j.language, j.format
       FROM scheduled_posts sp
       JOIN jobs j ON j.id = sp.job_id
       WHERE sp.state = 'queued' AND sp.publish_at <= ?
       ORDER BY CASE WHEN sp.platform = 'youtube' THEN 0 ELSE 1 END, sp.publish_at ASC`
    )
    .all(now.toISOString()) as Array<any>;

  const batch =
    options.maxPostsPerTick && options.maxPostsPerTick > 0
      ? due.slice(0, options.maxPostsPerTick)
      : due;

  let publishedCount = 0;
  let failedCount = 0;
  let deferredMirrors = 0;

  for (const post of batch) {
    const chConfig = configs.channelsFile.channels[post.channel_slug];
    if (!chConfig) continue;

    // Defer mirror posts until YouTube has verified PUBLISHED + live_url
    let ytLiveUrl: string | null = null;
    if (post.platform !== "youtube") {
      const ytSibling = db
        .prepare(`SELECT state, live_url FROM scheduled_posts WHERE job_id = ? AND platform = 'youtube'`)
        .get(post.job_id) as { state: string; live_url: string | null } | undefined;
      if (ytSibling && ytSibling.state !== "published") {
        deferredMirrors++;
        continue;
      }
      ytLiveUrl = ytSibling?.live_url || null;
    }

    // A concurrent tick may have already moved or claimed this row.
    if (getGlobalPause(db)) break;
    const claim = db.prepare("UPDATE scheduled_posts SET state='publishing', updated_at=? WHERE id=? AND state='queued' AND publish_at=?")
      .run(now.toISOString(), post.id, post.publish_at);
    if (!claim.changes) continue;

    let res: PublishResult = { ok: false, error: "Unsupported platform" };
    let tokens: ReturnType<typeof getTokenForKey> = {};
    try {
      tokens = getTokenForKey(db, post.integration_key, env.tokenEncryptionKey);
      if (post.platform === "youtube") {
        res = await publishToYouTube({
          channel: chConfig,
          job: post,
          accessToken: tokens.access,
          refreshToken: tokens.refresh,
          mediaDir: env.mediaDir,
          dryRun: env.dryRun,
        });
      } else if (post.platform === "instagram") {
        const igUserId = tokens.remoteAccountId || chConfig.destinations.instagram?.ig_user_id || "";
        let hashtags: string[] = [];
        try {
          hashtags = JSON.parse(post.hashtags_json || "[]");
        } catch {
          hashtags = [];
        }
        const { mainText } = formatForMirror({
          platform: "instagram",
          caption: post.caption,
          hashtags,
          forbiddenTerms: configs.policy.caption_rules.facebook_forbidden_internal_terms,
        });
        res = await publishInstagramReel({
          igUserId,
          videoPublicUrl: post.video_url,
          caption: mainText,
          accessToken: tokens.access,
          dryRun: env.dryRun,
          jobIdStr: post.content_id,
        });
      } else if (post.platform === "facebook") {
        const fbHubKey = chConfig.destinations.facebook?.hub;
        const fbPageId =
          tokens.remoteAccountId ||
          chConfig.destinations.facebook?.page_id ||
          (fbHubKey ? configs.channelsFile.shared_hubs[fbHubKey]?.page_id : "") ||
          "";
        res = await publishFacebookReel({
          pageId: fbPageId,
          videoPublicUrl: post.video_url,
          caption: post.caption,
          forbiddenTerms: configs.policy.caption_rules.facebook_forbidden_internal_terms,
          accessToken: tokens.access,
          dryRun: env.dryRun,
          jobIdStr: post.content_id,
        });
      } else if (post.platform === "threads") {
        const thHubKey = chConfig.destinations.threads?.hub;
        const thUserId =
          tokens.remoteAccountId ||
          chConfig.destinations.threads?.threads_user_id ||
          (thHubKey ? configs.channelsFile.shared_hubs[thHubKey]?.threads_user_id : "") ||
          configs.channelsFile.shared_hubs.threads?.threads_user_id ||
          "";
        res = await publishThreadsPost({
          threadsUserId: thUserId,
          caption: post.caption,
          videoPublicUrl: post.video_url,
          youtubeUrl: ytLiveUrl,
          accessToken: tokens.access,
          dryRun: env.dryRun,
          jobIdStr: post.content_id,
        });
      } else if (post.platform === "bluesky") {
        const shared = post.integration_key === "hub:bluesky" && tokens.verifiedBluesky;
        res = await publishToBluesky({
          handle: shared && tokens.access ? configs.channelsFile.shared_hubs.bluesky?.handle : undefined,
          appPassword: shared ? tokens.access : undefined,
          expectedDid: shared ? tokens.remoteAccountId : undefined,
          caption: post.caption,
          youtubeUrl: ytLiveUrl,
          dryRun: env.dryRun,
          jobIdStr: post.content_id,
        });
      }
    } catch (err: any) {
      res = { ok: false, error: err?.message || String(err) };
    }

    if (res.ok && res.liveUrl) {
      let commentPosted = 0;
      if (post.platform === "youtube" && res.remotePostId) {
        const debateQ = extractDebateQuestion(post.caption || "");
        if (debateQ) {
          const cRes = await postYouTubeFirstComment({
            videoId: res.remotePostId,
            text: debateQ,
            accessToken: tokens.access,
            refreshToken: tokens.refresh,
            dryRun: env.dryRun,
          });
          if (cRes.ok) commentPosted = 1;
        }
      }

      db.prepare(
        `UPDATE scheduled_posts SET state = 'published', remote_post_id = ?, live_url = ?, first_comment_posted = ?, updated_at = ? WHERE id = ?`
      ).run(res.remotePostId || null, res.liveUrl, commentPosted, now.toISOString(), post.id);

      if (post.platform === "youtube") {
        db.prepare(`UPDATE jobs SET status = 'published', updated_at = ? WHERE id = ?`).run(
          now.toISOString(),
          post.job_id
        );
        db.prepare(
          `UPDATE channels SET verified_published_count = verified_published_count + 1, updated_at = ? WHERE slug = ?`
        ).run(now.toISOString(), post.channel_slug);
      }

      appendAudit(db, "queue_worker", "published_verified", post.content_id, post.video_sha256, {
        platform: post.platform,
        live_url: res.liveUrl,
        first_comment_posted: commentPosted === 1,
      });
      publishedCount++;
    } else {
      const retries = Number(post.retry_count || 0) + 1;
      const nextState = retries >= 3 ? "failed" : "queued";
      const nextAt =
        nextState === "queued" ? new Date(now.getTime() + 15 * 60000).toISOString() : post.publish_at;
      db.prepare(
        `UPDATE scheduled_posts SET state = ?, retry_count = ?, publish_at = ?, error_message = ?, updated_at = ? WHERE id = ?`
      ).run(nextState, retries, nextAt, res.error || "Unknown error", now.toISOString(), post.id);
      if (nextState === "failed") {
        failedCount++;
        appendAudit(db, "queue_worker", "publish_failed", post.content_id, post.video_sha256, {
          platform: post.platform,
          error: res.error,
        });
        if (env.alertWebhookUrl) {
          await sendAlert(
            env.alertWebhookUrl,
            `Publish Failed (${post.channel_slug} / ${post.platform})`,
            `${post.title}: ${res.error}`
          );
        }
      }
    }
  }

  return { paused: false, rescheduledAntiBurst, publishedCount, failedCount, deferredMirrors };
}
