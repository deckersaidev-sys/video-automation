import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfigs } from "../src/config.js";
import { openDatabase } from "../src/db/database.js";
import { evaluateExperiments } from "../src/services/experimentEngine.js";
import { channelGrowthScorecards } from "../src/services/growthManager.js";

test("Growth compares matched YouTube ages and waits for every A/B arm", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-growth-"));
  const configs = loadConfigs();
  const db = openDatabase(path.join(dir, "db.sqlite"), configs);
  const slug = "curionila-main";
  const snap = db.prepare(`INSERT INTO analytics_snapshots
    (channel_slug, content_id, platform, age_hours, views, avg_pct_viewed, subs_gained, captured_at, metric_flags)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const add = (id: string, age: number, views: number, retention: number, subs: number, site = "youtube") =>
    snap.run(slug, id, site, age, views, retention, subs, "2026-12-14T08:00:00Z", retention > 0 ? 3 : 1);
  try {
    add("one", 23, 9, 20, 1);
    add("one", 24, 20, 50, 2);
    add("one", 24, 21, 50, 2);
    add("two", 25, 79, 70, 3);
    add("three", 23, 7, 0, 1);
    add("outside", 40, 999, 100, 7);
    add("fb", 24, 999, 100, 80, "facebook");
    add("one", 168, 200, 65, 6);
    add("one", 190, 999, 30, 90);
    const score = channelGrowthScorecards(db, configs);
    const daily = score["24h"].find(row => row.channel_slug === slug)!;
    assert.deepEqual([daily.videos, daily.views, daily.avg_pct_viewed, daily.subs_gained, daily.retention_videos],
      [3, 107, 65.8, 6, 2]);
    assert.equal(score["7d"].find(row => row.channel_slug === slug)!.views, 200);
    assert.equal(score["7d"].find(row => row.channel_slug === "curionila-pets")!.views, null);

    configs.experiments.active = [{ id: "TEST", channel_slug: slug, variable: "hook", arms: { A: "a", B: "b", C: "c" } }];
    const tag = db.prepare(`INSERT INTO experiments_log (experiment_id, arm, job_id, content_id, channel_slug, title, created_at, updated_at)
      VALUES ('TEST', ?, ?, ?, ?, 'Fixture', 'now', 'now')`);
    for (const [arm, views, n] of [["A", 100, 6], ["B", 140, 6], ["C", 300, 5]] as const) {
      for (let i = 0; i < n; i++) {
        const id = arm + i;
        tag.run(arm, null, id, slug);
        add(id, 48, views, 70, 2);
        add(id, 168, 10000, 20, 50);
      }
    }
    assert.equal(evaluateExperiments(db, configs)[0].recommendation, "collecting");
    tag.run("C", null, "C5", slug);
    add("C5", 48, 300, 70, 2);
    const experiment = evaluateExperiments(db, configs)[0];
    assert.equal(experiment.recommendation, "adopt_C");
    assert.equal(experiment.stats.C.median_views_48h, 300);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
