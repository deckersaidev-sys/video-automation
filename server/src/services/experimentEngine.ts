import { AppConfigs } from "../config.js";
import { AppDb } from "../db/database.js";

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
  const rows = db.prepare(`SELECT * FROM experiments_log`).all() as Array<{
    experiment_id: string;
    arm: string;
    views_48h: number | null;
    subs_per_1k: number | null;
  }>;

  return (configs.experiments.active || []).map((exp: any) => {
    const armStats: Record<string, any> = {};
    for (const armKey of Object.keys(exp.arms || {})) {
      const items = rows.filter((r) => r.experiment_id === exp.id && r.arm === armKey);
      const viewsList = items.map((i) => i.views_48h).filter((v): v is number => v !== null);
      const subsList = items.map((i) => i.subs_per_1k).filter((v): v is number => v !== null);
      armStats[armKey] = {
        label: exp.arms[armKey],
        total_tagged: items.length,
        measured_48h: viewsList.length,
        median_views_48h: median(viewsList),
        median_subs_per_1k: median(subsList),
      };
    }

    const armsArr = Object.entries(armStats);
    let recommendation = "collecting";
    if (armsArr.length >= 2) {
      const aMed = armsArr[0][1].median_views_48h;
      const bMed = armsArr[1][1].median_views_48h;
      const aCount = armsArr[0][1].measured_48h;
      const bCount = armsArr[1][1].measured_48h;
      if (aCount >= 6 && bCount >= 6 && aMed && bMed) {
        if (bMed >= aMed * 1.5) recommendation = `adopt_${armsArr[1][0]}`;
        else if (aMed >= bMed * 1.5) recommendation = `adopt_${armsArr[0][0]}`;
        else if (aCount >= 10 && bCount >= 10) recommendation = "no_difference";
      }
    }
    return { ...exp, stats: armStats, recommendation };
  });
}
