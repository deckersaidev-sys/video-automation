import { AppConfigs } from "../config.js";
import { AppDb } from "../db/database.js";
import { selectYouTubeSnapshots, snapshotKey } from "./growthManager.js";

export interface AssignedExperiment {
  experimentId: string | null;
  arm: string | null;
}

export function assignExperiment(
  db: AppDb,
  params: { channelSlug: string; format: "short" | "long"; styleFamily: string; publishAt: Date }
): AssignedExperiment {
  if (params.format !== "short") {
    return { experimentId: null, arm: null };
  }

  if (params.channelSlug === "curionila-main") {
    // Check every 3rd main short -> MAIN-S1 arm B (cinematic-painterly), does NOT advance MAIN-C1
    const totalMain = (
      db
        .prepare(`SELECT COUNT(*) as c FROM jobs WHERE channel_slug = 'curionila-main' AND format = 'short' AND status != 'rejected'`)
        .get() as { c: number }
    ).c;

    if (params.styleFamily.includes("cinematic") || totalMain % 3 === 2) {
      return { experimentId: "MAIN-S1", arm: "B" };
    }

    const lastC1 = db
      .prepare(
        `SELECT arm FROM experiments_log WHERE experiment_id = 'MAIN-C1' ORDER BY id DESC LIMIT 1`
      )
      .get() as { arm: string } | undefined;
    const nextArm = lastC1?.arm === "B" ? "A" : "B";
    return { experimentId: "MAIN-C1", arm: nextArm };
  }

  if (params.channelSlug === "curionila-pets") {
    const lastH1 = db
      .prepare(
        `SELECT arm FROM experiments_log WHERE experiment_id = 'PETS-H1' ORDER BY id DESC LIMIT 1`
      )
      .get() as { arm: string } | undefined;
    const nextArm = lastH1?.arm === "B" ? "A" : "B";
    return { experimentId: "PETS-H1", arm: nextArm };
  }

  return { experimentId: null, arm: null };
}

export function logExperimentEntry(
  db: AppDb,
  params: {
    experimentId: string;
    arm: string;
    jobId: number;
    contentId: string;
    channelSlug: string;
    title: string;
    publishedAt?: string;
  }
): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO experiments_log (experiment_id, arm, job_id, content_id, channel_slug, title, published_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    params.experimentId,
    params.arm,
    params.jobId,
    params.contentId,
    params.channelSlug,
    params.title,
    params.publishedAt || null,
    now,
    now
  );
}

function median(nums: number[]): number | null {
  if (nums.length === 0) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

export function evaluateExperiments(db: AppDb, configs: AppConfigs): Array<any> {
  const rows = db.prepare(`SELECT experiment_id, arm, channel_slug, content_id FROM experiments_log ORDER BY id DESC`).all() as Array<{
    experiment_id: string;
    arm: string;
    channel_slug: string;
    content_id: string;
  }>;
  const at48h = selectYouTubeSnapshots(db, 48, 4);

  return (configs.experiments.active || []).map((exp: any) => {
    const armStats: Record<string, {
      label: string; total_tagged: number; measured_48h: number;
      median_views_48h: number | null; median_subs_per_1k: number | null;
    }> = {};
    const seen = new Set<string>();
    const assigned = rows.filter(row => row.experiment_id === exp.id && row.channel_slug === exp.channel_slug &&
      Object.hasOwn(exp.arms || {}, row.arm)).filter(row => {
      const key = snapshotKey(row.channel_slug, row.content_id);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    for (const arm of Object.keys(exp.arms || {})) {
      const items = assigned.filter(row => row.arm === arm);
      const samples = items.flatMap(row => {
        const sample = at48h.get(snapshotKey(row.channel_slug, row.content_id));
        return sample ? [sample] : [];
      });
      armStats[arm] = {
        label: exp.arms[arm],
        total_tagged: items.length,
        measured_48h: samples.length,
        median_views_48h: median(samples.map(sample => sample.views)),
        median_subs_per_1k: median(samples.filter(sample => sample.views > 0).map(sample => sample.subs_gained * 1000 / sample.views)),
      };
    }

    const arms = Object.entries(armStats);
    let recommendation = "collecting";
    if (arms.length >= 2 && arms.every(([, stats]) => stats.measured_48h >= 6)) {
      const ranked = arms.slice().sort(([, a], [, b]) => b.median_views_48h! - a.median_views_48h!);
      const leader = ranked[0][1].median_views_48h!;
      const runnerUp = ranked[1][1].median_views_48h!;
      if (runnerUp > 0 && leader >= runnerUp * 1.5) recommendation = `adopt_${ranked[0][0]}`;
      else if (arms.every(([, stats]) => stats.measured_48h >= 10)) recommendation = "no_difference";
    }
    return { ...exp, stats: armStats, recommendation, metric_label: "Median YouTube views near 48 hours",
      minimum_per_arm: 6, sample_window_hours: [44, 52] };
  });
}
