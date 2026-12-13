import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfigs, resolveDefaultDataDir } from "../src/config.js";
import { openDatabase, setGlobalPause } from "../src/db/database.js";
import { buildServer } from "../src/index.js";
import { approveJobManually, registerAndEvaluateJob } from "../src/services/approvalRamp.js";
import { formatForYouTube, sanitizeForFacebook } from "../src/services/captionSanitizer.js";
import { runQueueTick } from "../src/services/queueWorker.js";
import { validateSlot } from "../src/services/slotGuard.js";

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "curionila-srv-"));
  const dbPath = path.join(dir, "test.sqlite");
  const mediaDir = path.join(dir, "media");
  fs.mkdirSync(mediaDir, { recursive: true });
  const configs = loadConfigs();
  const db = openDatabase(dbPath, configs);
  return { dir, dbPath, mediaDir, configs, db };
}

test("12 channels seed and validate cleanly", () => {
  const { configs, db, dir } = makeTempEnv();
  try {
    assert.equal(Object.keys(configs.channelsFile.channels).length, 12);
    const rows = db.prepare(`SELECT slug FROM channels`).all() as Array<{ slug: string }>;
    assert.equal(rows.length, 12);
    for (const slug of ["maestro-nilo", "curionila-hindi", "curionila-casos", "curionila-main", "curionila-pets"]) {
      assert.ok(rows.some((r) => r.slug === slug), `Missing channel ${slug}`);
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Slot Guard enforces dead hours, bad titles, dedupe, translated copy, short/long gap, and daily caps", () => {
  const { configs, db, dir } = makeTempEnv();
  try {
    const baseNow = new Date("2026-12-12T00:00:00Z");

    // 1. Brasil dead hours 03:00Z-05:00Z
    for (const hr of ["03:00:00Z", "04:30:00Z", "05:15:00Z"]) {
      const res = validateSlot(db, configs, {
        channelSlug: "curionila-brasil",
        title: "Por que a capivara é tão calma?",
        language: "pt-BR",
        format: "short",
        publishAt: new Date(`2026-12-13T${hr}`),
        now: baseNow,
      });
      assert.equal(res.ok, false, `Brasil should block ${hr}`);
    }

    // 2. Main ES 10:30Z, Main EN 05:00Z, Mazhavara 19:00Z
    assert.equal(
      validateSlot(db, configs, {
        channelSlug: "curionila-main",
        title: "¿Por qué duerme el delfín con un ojo abierto?",
        language: "es",
        format: "short",
        publishAt: new Date("2026-12-13T10:30:00Z"),
        now: baseNow,
      }).ok,
      false
    );
    assert.equal(
      validateSlot(db, configs, {
        channelSlug: "curionila-main",
        title: "Why do dolphins sleep with one eye open?",
        language: "en",
        format: "short",
        publishAt: new Date("2026-12-13T05:00:00Z"),
        now: baseNow,
      }).ok,
      false
    );
    assert.equal(
      validateSlot(db, configs, {
        channelSlug: "mazhavara-stories",
        title: "കേരളത്തിലെ പഴയ കഥ",
        language: "ml",
        format: "short",
        publishAt: new Date("2026-12-13T19:00:00Z"),
        now: baseNow,
      }).ok,
      false
    );

    // 3. Forbidden '|' and '#1' in title
    assert.equal(
      validateSlot(db, configs, {
        channelSlug: "curionila-main",
        title: "¿Sabías esto? | Serie #1",
        language: "es",
        format: "short",
        publishAt: new Date("2026-12-13T18:30:00Z"),
        now: baseNow,
      }).ok,
      false
    );

    // 4. Insert an approved Short on CurioNila Main at 2026-12-13T18:30:00Z
    const { job } = registerAndEvaluateJob(
      db,
      configs,
      {
        content_id: "job-pulpo-es",
        channel_slug: "curionila-main",
        format: "short",
        language: "es",
        title: "¿Por qué el pulpo tiene tres corazones gigantes?",
        caption: "¿Cuántos corazones crees que necesita? Comenta.",
        video_url: "/media/p1.mp4",
        video_sha256: "sha_11111111",
        script_sha256: "scr_11111111",
        qa_passed: true,
      },
      { now: baseNow }
    );
    approveJobManually(db, configs, {
      jobId: job.id,
      actor: "owner",
      publishAt: new Date("2026-12-13T18:30:00Z"),
      now: baseNow,
    });

    // Same-language topic clash within 14d
    const dupRes = validateSlot(db, configs, {
      channelSlug: "curionila-3d",
      title: "¿Por qué el pulpo tiene tres corazones?",
      language: "es",
      format: "short",
      publishAt: new Date("2026-12-15T19:00:00Z"),
      now: baseNow,
    });
    assert.equal(dupRes.ok, false);

    // Translated copy on SAME channel within 14d (distinctive word 'corazones'/'coracoes' or 'pulpo' vs number '3' -> test 'octopus' / 'giant' / '3' or shared cognate 'elefante')
    const { job: jEle } = registerAndEvaluateJob(
      db,
      configs,
      {
        content_id: "job-elefante-es",
        channel_slug: "curionila-main",
        format: "short",
        language: "es",
        title: "¿Por qué el elefante africano escucha con las patas 10 kilómetros?",
        caption: "Increíble.",
        video_url: "/media/e1.mp4",
        video_sha256: "sha_22222222",
        script_sha256: "scr_22222222",
        qa_passed: true,
      },
      { now: baseNow }
    );
    approveJobManually(db, configs, {
      jobId: jEle.id,
      actor: "owner",
      publishAt: new Date("2026-12-14T18:30:00Z"),
      now: baseNow,
    });

    const transRes = validateSlot(db, configs, {
      channelSlug: "curionila-main",
      title: "Why does the African elephant hear 10 kilometers away?",
      language: "en",
      format: "short",
      publishAt: new Date("2026-12-16T21:30:00Z"),
      now: baseNow,
    });
    assert.equal(transRes.ok, false);

    // Short / Long-Form < 4h apart on same channel (2026-12-13 18:30 vs 20:30 = 2h gap)
    const slRes = validateSlot(db, configs, {
      channelSlug: "curionila-main",
      title: "¿Cómo funcionan las mareas oceánicas en el planeta?",
      language: "es",
      format: "long",
      publishAt: new Date("2026-12-13T21:00:00Z"),
      now: baseNow,
    });
    assert.equal(slRes.ok, false);

    // Daily cap (curionila-main max_per_day = 2)
    const { job: j2 } = registerAndEvaluateJob(
      db,
      configs,
      {
        content_id: "job-ballena-es",
        channel_slug: "curionila-main",
        format: "short",
        language: "es",
        title: "¿Cuánto pesa el corazón de una ballena azul?",
        caption: "¿Sabías esto?",
        video_url: "/media/b1.mp4",
        video_sha256: "sha_33333333",
        script_sha256: "scr_33333333",
        qa_passed: true,
      },
      { now: baseNow }
    );
    approveJobManually(db, configs, {
      jobId: j2.id,
      actor: "owner",
      publishAt: new Date("2026-12-13T14:30:00Z"),
      now: baseNow,
    });
    const capRes = validateSlot(db, configs, {
      channelSlug: "curionila-main",
      title: "¿Por qué brillan las luciérnagas en la oscuridad?",
      language: "es",
      format: "short",
      publishAt: new Date("2026-12-13T22:00:00Z"),
      now: baseNow,
    });
    assert.equal(capRes.ok, false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Approval Ramp requires first 3 verified publishes, then auto-schedules, and respects global pause", async () => {
  const { configs, db, dir, mediaDir } = makeTempEnv();
  try {
    const t0 = new Date("2026-12-12T10:00:00Z");

    const rampTitles = [
      "¿Por qué tu gato amasa las mantas suaves?",
      "¿Cómo te habla un perro moviendo la cola?",
      "¿Por qué los loros imitan voces humanas?",
    ];
    // Jobs 1, 2, 3 must enter pending_review and publish via dry-run worker
    for (let i = 1; i <= 3; i++) {
      const sub = registerAndEvaluateJob(
        db,
        configs,
        {
          content_id: `pets-ramp-${i}`,
          channel_slug: "curionila-pets",
          format: "short",
          language: "es",
          title: rampTitles[i - 1],
          caption: "¿Tu mascota también lo hace?",
          video_url: `/media/pets-${i}.mp4`,
          video_sha256: `sha_pets_${i}`,
          script_sha256: `scr_pets_${i}`,
          qa_passed: true,
        },
        { now: t0 }
      );
      assert.equal(sub.mode, "pending_review");
      const slotDate = new Date(Date.UTC(2026, 11, 13 + i, 15, 30, 0));
      approveJobManually(db, configs, { jobId: sub.job.id, actor: "owner", publishAt: slotDate, now: t0 });
      // Advance worker clock past slotDate (+25m) -> publishes YouTube & FB mirror
      const tickRes = await runQueueTick(
        db,
        configs,
        { mediaDir, dryRun: true, tokenEncryptionKey: "", alertWebhookUrl: "" },
        { now: new Date(slotDate.getTime() + 25 * 60000) }
      );
      assert.ok(tickRes.publishedCount >= 1);
    }

    const chState = db.prepare(`SELECT verified_published_count FROM channels WHERE slug = 'curionila-pets'`).get() as {
      verified_published_count: number;
    };
    assert.equal(chState.verified_published_count, 3);

    // Job 4 must AUTO-SCHEDULE with auto-assigned PETS-H1 arm + legal slot + staggered mirror + TikTok manual card!
    const tAfter = new Date("2026-12-17T10:00:00Z");
    const sub4 = registerAndEvaluateJob(
      db,
      configs,
      {
        content_id: "pets-auto-4",
        channel_slug: "curionila-pets",
        format: "short",
        language: "es",
        title: "¿Por qué tu conejo salta dando giros en el aire?",
        caption: "¿Tu conejo hace binkies también?",
        video_url: "/media/pets-4.mp4",
        video_sha256: "sha_pets_4",
        script_sha256: "scr_pets_4",
        qa_passed: true,
      },
      { now: tAfter }
    );
    assert.equal(sub4.mode, "auto_scheduled");
    assert.equal(sub4.job.experiment_id, "PETS-H1");
    assert.ok(sub4.scheduled.some((s) => s.platform === "youtube"));
    assert.ok(sub4.scheduled.some((s) => s.platform === "facebook"));
    assert.ok(sub4.scheduled.some((s) => s.platform === "tiktok" && s.state === "manual_tiktok"));

    const auditCount = (
      db.prepare(`SELECT COUNT(*) as c FROM approval_audit WHERE content_id = 'pets-auto-4' AND action = 'auto_scheduled'`).get() as {
        c: number;
      }
    ).c;
    assert.equal(auditCount, 1);

    // Global pause must stop auto-scheduling immediately
    setGlobalPause(db, true);
    const sub5 = registerAndEvaluateJob(
      db,
      configs,
      {
        content_id: "pets-paused-5",
        channel_slug: "curionila-pets",
        format: "short",
        language: "es",
        title: "¿Por qué los hurones esconden calcetines?",
        caption: "¿Te ha pasado?",
        video_url: "/media/pets-5.mp4",
        video_sha256: "sha_pets_5",
        script_sha256: "scr_pets_5",
        qa_passed: true,
      },
      { now: tAfter }
    );
    assert.equal(sub5.mode, "pending_review");
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CaptionSanitizer strips URLs and internal notes from Facebook while keeping YouTube sources", () => {
  const raw = [
    "¿Sabías por qué el cielo es azul?",
    "The Flow generation was rejected and is not used.",
    "Verified with maths_check.py locally.",
    "Source: https://science.nasa.gov/sky-color",
    "Learn more at https://example.com/details today!",
  ].join("\n");

  const fb = sanitizeForFacebook(raw);
  assert.ok(!fb.includes("https://"));
  assert.ok(!fb.includes("maths_check.py"));
  assert.ok(!fb.includes("Flow generation"));
  assert.ok(fb.includes("cielo es azul"));

  const yt = formatForYouTube({
    caption: "¿Sabías por qué el cielo es azul?",
    chapters: "00:00 Intro\n00:45 Physics",
    sources: ["https://science.nasa.gov/sky-color"],
    hashtags: ["#Ciencia"],
    disclosure: "Original educational animation.",
  });
  assert.ok(yt.includes("https://science.nasa.gov/sky-color"));
  assert.ok(yt.includes("00:00 Intro"));
});

test("Anti-burst Catch-Up reschedules overdue jobs to spaced legal future slots", async () => {
  const { configs, db, dir, mediaDir } = makeTempEnv();
  try {
    const past = new Date("2026-12-08T10:00:00Z");
    const now = new Date("2026-12-12T10:00:00Z");

    const topics = [
      "¿Cómo ven los colores las abejas?",
      "¿Por qué los flamencos son rosados?",
      "¿Cuánto duerme un tiburón blanco?",
    ];
    for (let i = 0; i < 3; i++) {
      const sub = registerAndEvaluateJob(
        db,
        configs,
        {
          content_id: `overdue-${i}`,
          channel_slug: "curionila-main",
          format: "short",
          language: "es",
          title: topics[i],
          video_url: `/media/ov-${i}.mp4`,
          video_sha256: `sha_ov_${i}`,
          script_sha256: `scr_ov_${i}`,
          qa_passed: true,
        },
        { now: past }
      );
      approveJobManually(db, configs, {
        jobId: sub.job.id,
        actor: "owner",
        publishAt: new Date(Date.UTC(2026, 11, 9 + i, 18, 30, 0)),
        now: past,
        skipLeadTimeCheck: true,
      });
    }

    const res = await runQueueTick(
      db,
      configs,
      { mediaDir, dryRun: true, tokenEncryptionKey: "", alertWebhookUrl: "" },
      { now }
    );
    assert.equal(res.rescheduledAntiBurst, 3);
    assert.equal(res.publishedCount, 0);

    const ytRows = db
      .prepare(`SELECT publish_at FROM scheduled_posts WHERE platform = 'youtube' ORDER BY publish_at ASC`)
      .all() as Array<{ publish_at: string }>;
    assert.equal(ytRows.length, 3);
    // Verify none are in the past and at least 2 hours apart
    for (let i = 0; i < ytRows.length; i++) {
      const dt = new Date(ytRows[i].publish_at);
      assert.ok(dt.getTime() > now.getTime());
      if (i > 0) {
        const gapHrs = (dt.getTime() - new Date(ytRows[i - 1].publish_at).getTime()) / 3600000;
        assert.ok(gapHrs >= 2, `Expected >=2h gap, got ${gapHrs}`);
      }
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("STUDIO_API_SECRET protects /api routes while leaving /api/health and OAuth callback reachable", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "curionila-auth-"));
  const { app } = buildServer({
    dbPath: path.join(dir, "auth.sqlite"),
    mediaDir: path.join(dir, "media"),
    dryRun: true,
    enableCron: false,
    studioApiSecret: "super-secret-test-key",
  });
  try {
    const healthRes = await app.inject({ method: "GET", url: "/api/health" });
    assert.equal(healthRes.statusCode, 200);
    assert.equal(healthRes.json().auth_protected, true);

    const noAuth = await app.inject({ method: "GET", url: "/api/channels" });
    assert.equal(noAuth.statusCode, 401);

    const badAuth = await app.inject({
      method: "GET",
      url: "/api/channels",
      headers: { "x-studio-secret": "wrong-secret" },
    });
    assert.equal(badAuth.statusCode, 401);

    const okAuth = await app.inject({
      method: "GET",
      url: "/api/channels",
      headers: { "x-studio-secret": "super-secret-test-key" },
    });
    assert.equal(okAuth.statusCode, 200);
    assert.equal(okAuth.json().channels.length, 12);

    const oauthCb = await app.inject({ method: "GET", url: "/api/oauth/google/callback" });
    assert.notEqual(oauthCb.statusCode, 401);
    assert.equal(oauthCb.statusCode, 400);

    const cronNoAuth = await app.inject({ method: "GET", url: "/api/cron/tick" });
    assert.equal(cronNoAuth.statusCode, 401);

    const cronBadAuth = await app.inject({ method: "GET", url: "/api/cron/tick?key=wrong-secret" });
    assert.equal(cronBadAuth.statusCode, 401);

    const cronOk = await app.inject({ method: "GET", url: "/api/cron/tick?key=super-secret-test-key" });
    assert.equal(cronOk.statusCode, 200);
    const cronBody = cronOk.json();
    assert.equal(cronBody.ok, true);
    assert.ok(cronBody.queue && typeof cronBody.queue.publishedCount === "number");
    assert.ok(cronBody.oauth && typeof cronBody.oauth.checked === "number");
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveDefaultDataDir persists Hostinger data outside rotating hbuilds versions directory", () => {
  assert.equal(
    resolveDefaultDataDir("/home/u123456/domains/vantalume.com/hbuilds/versions/42/nodejs"),
    "/home/u123456/domains/vantalume.com/curionila-data"
  );
});


