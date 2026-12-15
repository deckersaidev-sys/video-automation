import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { getEnvConfig, loadConfigs, resolveDefaultDataDir } from "../src/config.js";
import { openDatabase, setGlobalPause } from "../src/db/database.js";
import { buildServer } from "../src/index.js";
import { approveJobManually, registerAndEvaluateJob, scheduleJobDestinations } from "../src/services/approvalRamp.js";
import { formatForYouTube, sanitizeForFacebook } from "../src/services/captionSanitizer.js";
import { decryptToken } from "../src/services/oauthMonitor.js";
import { publishFacebookReel, publishInstagramReel, publishThreadsPost } from "../src/services/publishers/meta.js";
import { resolveYouTubeMediaStream } from "../src/services/publishers/youtube.js";
import { runQueueTick } from "../src/services/queueWorker.js";
import {
  evaluateR2CleanupPlan,
  getR2CleanupStatus,
  R2StorageClient,
  runDailyR2CleanupIfDue,
  runR2Cleanup,
} from "../src/services/r2Cleanup.js";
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

test("YouTube OAuth rejects unsolicited callbacks and issues unique opaque state", async () => {
  const { db, dir, dbPath, mediaDir } = makeTempEnv();
  db.close();
  const oldId = process.env.GOOGLE_CLIENT_ID;
  const oldSecret = process.env.GOOGLE_CLIENT_SECRET;
  process.env.GOOGLE_CLIENT_ID = "test-client";
  process.env.GOOGLE_CLIENT_SECRET = "test-secret";
  const { app, db: serverDb } = buildServer({ dbPath, mediaDir, enableCron: false, studioApiSecret: "test-auth" });
  try {
    const headers = { "x-studio-secret": "test-auth" };
    const invalid = await app.inject({ url: "/api/oauth/google/callback?code=fake&state=curionila-main" });
    assert.equal(invalid.statusCode, 400);
    const unknown = await app.inject({ url: "/api/oauth/google/url?channel_slug=unknown", headers });
    assert.equal(unknown.statusCode, 400);
    const first = await app.inject({ url: "/api/oauth/google/url?channel_slug=curionila-main", headers });
    const second = await app.inject({ url: "/api/oauth/google/url?channel_slug=curionila-main", headers });
    const nonce = new URL(first.json().url).searchParams.get("state");
    assert.match(nonce!, /^[a-f0-9]{64}$/);
    assert.notEqual(nonce, new URL(second.json().url).searchParams.get("state"));
    assert.equal((serverDb.prepare("SELECT count(*) AS n FROM oauth_tokens WHERE provider = 'youtube' AND status = 'connected'").get() as any).n, 0);
  } finally {
    await app.close();
    if (oldId === undefined) delete process.env.GOOGLE_CLIENT_ID; else process.env.GOOGLE_CLIENT_ID = oldId;
    if (oldSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET; else process.env.GOOGLE_CLIENT_SECRET = oldSecret;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("13 channels seed and validate cleanly", () => {
  const { configs, db, dir } = makeTempEnv();
  try {
    assert.equal(Object.keys(configs.channelsFile.channels).length, 13);
    const rows = db.prepare(`SELECT slug FROM channels`).all() as Array<{ slug: string }>;
    assert.equal(rows.length, 13);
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
    // Jobs 1, 2, 3 require manual review. Each dry run leaves real queue rows unchanged.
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
      assert.equal(tickRes.publishedCount, 0);
      assert.ok(tickRes.previewDueCount! >= 1);
      const yt = db.prepare("SELECT state, live_url FROM scheduled_posts WHERE job_id=? AND platform='youtube'")
        .get(sub.job.id) as { state: string; live_url: string | null };
      assert.equal(yt.state, "queued");
      assert.equal(yt.live_url, null);
    }

    const chState = db.prepare(`SELECT verified_published_count FROM channels WHERE slug = 'curionila-pets'`).get() as {
      verified_published_count: number;
    };
    assert.equal(chState.verified_published_count, 0);
    // Fixture: represent three genuinely verified publications without sending anything externally.
    db.prepare("UPDATE channels SET verified_published_count=3 WHERE slug='curionila-pets'").run();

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
      { mediaDir, dryRun: false, tokenEncryptionKey: "", alertWebhookUrl: "" },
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
    assert.equal(okAuth.json().channels.length, 13);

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

test("Meta /inspect & /connect verify Pages + @curio_nila IG ID, encrypt tokens, and strip raw tokens", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "curionila-meta-"));
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    const u = String(input);
    if (u.includes("/me?fields=id,name")) {
      return new Response(JSON.stringify({ id: "99887766", name: "Owner" }), { status: 200 });
    }
    if (u.includes("/me/permissions")) {
      return new Response(
        JSON.stringify({
          data: [
            { permission: "pages_show_list", status: "granted" },
            { permission: "pages_read_engagement", status: "granted" },
            { permission: "pages_manage_posts", status: "granted" },
            { permission: "instagram_basic", status: "granted" },
            { permission: "instagram_content_publish", status: "granted" },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("/me/accounts")) {
      return new Response(
        JSON.stringify({
          data: [
            { id: "61597448902045", name: "Curio 3D Lab", access_token: "page-tok-3d", tasks: ["MANAGE", "CREATE_CONTENT"] },
            {
              id: "61597130518572",
              name: "CurioNila",
              access_token: "page-tok-main",
              tasks: ["MANAGE", "CREATE_CONTENT"],
              instagram_business_account: { id: "17841499887766", username: "curio_nila" },
            },
            { id: "61597115224422", name: "CurioNila Pets", access_token: "page-tok-pets", tasks: ["MANAGE", "CREATE_CONTENT"] },
            { id: "61597999999999", name: "Mazhavara Stories", access_token: "page-tok-mazha", tasks: ["MANAGE", "CREATE_CONTENT"] },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("/17841499887766?fields=id,username")) {
      return new Response(JSON.stringify({ id: "17841499887766", username: "curio_nila" }), { status: 200 });
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  }) as typeof fetch;

  const encKey = "0123456789abcdef0123456789abcdef";
  const dbPath = path.join(dir, "meta.sqlite");
  const { app, db } = buildServer({
    dbPath,
    mediaDir: path.join(dir, "media"),
    dryRun: true,
    enableCron: false,
    studioApiSecret: "meta-sec",
    tokenEncryptionKey: encKey,
  });

  try {
    const inspectRes = await app.inject({
      method: "POST",
      url: "/api/oauth/meta/inspect",
      headers: { "x-studio-secret": "meta-sec" },
      payload: { access_token: "meta-user-secret-token-xyz" },
    });
    assert.equal(inspectRes.statusCode, 200);
    const insp = inspectRes.json();
    assert.equal(insp.mapped_facebook.filter((m: any) => m.matched).length, 4);
    assert.equal(insp.mapped_instagram[0].remote_account_id, "17841499887766");
    assert.equal(inspectRes.payload.includes("page-tok-"), false);
    assert.equal(inspectRes.payload.includes("meta-user-secret-token"), false);

    // Must require explicit confirm=true
    const unconfirmed = await app.inject({
      method: "POST",
      url: "/api/oauth/meta/connect",
      headers: { "x-studio-secret": "meta-sec" },
      payload: { access_token: "meta-user-secret-token-xyz" },
    });
    assert.equal(unconfirmed.statusCode, 400);

    const connRes = await app.inject({
      method: "POST",
      url: "/api/oauth/meta/connect",
      headers: { "x-studio-secret": "meta-sec" },
      payload: { access_token: "meta-user-secret-token-xyz", confirm: true },
    });
    assert.equal(connRes.statusCode, 200);
    const conn = connRes.json();
    assert.equal(conn.connected.length, 5);
    assert.equal(conn.missing.length, 0);
    assert.equal(connRes.payload.includes("page-tok-"), false);

    const igRow = db
      .prepare(`SELECT remote_account_id, access_token_enc FROM oauth_tokens WHERE account_key = 'curionila-main:instagram'`)
      .get() as { remote_account_id: string; access_token_enc: string };
    assert.equal(igRow.remote_account_id, "17841499887766");
    assert.ok(igRow.access_token_enc.startsWith("enc:v1:"));
    assert.equal(decryptToken(igRow.access_token_enc, encKey), "meta-user-secret-token-xyz");

    const mazRow = db
      .prepare(`SELECT remote_account_id, access_token_enc FROM oauth_tokens WHERE account_key = 'mazhavara-stories:facebook'`)
      .get() as { remote_account_id: string; access_token_enc: string };
    assert.equal(mazRow.remote_account_id, "61597999999999");
    assert.equal(decryptToken(mazRow.access_token_enc, encKey), "page-tok-mazha");
  } finally {
    globalThis.fetch = origFetch;
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Threads /connect enforces @curio3dlab match, encrypts token + numeric ID, and /polls/:id/publish-threads decrypts it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "curionila-th-"));
  const origFetch = globalThis.fetch;
  const capturedCalls: Array<{ url: string; body?: any }> = [];

  let mockHandle = "wronguser";
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input);
    const bodyObj = init?.body ? JSON.parse(String(init.body)) : undefined;
    capturedCalls.push({ url, body: bodyObj });

    if (url.startsWith("https://graph.threads.net/v1.0/me")) {
      return new Response(JSON.stringify({ id: "26112233445566", username: mockHandle, name: "Curio 3D Lab" }), {
        status: 200,
      });
    }
    if (url.includes("/threads_publishing_limit")) {
      return new Response(JSON.stringify({ data: [{ quota_usage: 0, config: { quota_total: 250 } }] }), {
        status: 200,
      });
    }
    if (url.endsWith("/26112233445566/threads")) {
      return new Response(JSON.stringify({ id: "th_container_123" }), { status: 200 });
    }
    if (url.endsWith("/26112233445566/threads_publish")) {
      return new Response(JSON.stringify({ id: "th_post_999" }), { status: 200 });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  }) as typeof fetch;

  const encKey = "fedcba9876543210fedcba9876543210";
  const { app, db } = buildServer({
    dbPath: path.join(dir, "th.sqlite"),
    mediaDir: path.join(dir, "media"),
    dryRun: false,
    enableCron: false,
    studioApiSecret: "th-sec",
    tokenEncryptionKey: encKey,
  });

  try {
    // Mismatch handle rejected
    const badHandleRes = await app.inject({
      method: "POST",
      url: "/api/oauth/threads/connect",
      headers: { "x-studio-secret": "th-sec" },
      payload: { access_token: "threads-secret-token-abc", verify_only: false },
    });
    assert.equal(badHandleRes.statusCode, 400);

    // verify_only does not persist
    mockHandle = "curio3dlab";
    const verifyRes = await app.inject({
      method: "POST",
      url: "/api/oauth/threads/connect",
      headers: { "x-studio-secret": "th-sec" },
      payload: { access_token: "threads-secret-token-abc", verify_only: true },
    });
    assert.equal(verifyRes.statusCode, 200);
    assert.equal(verifyRes.json().remote_account_id, "26112233445566");
    const preRow = db.prepare(`SELECT status FROM oauth_tokens WHERE account_key = 'hub:threads'`).get() as { status: string };
    assert.equal(preRow.status, "disconnected");

    // Persist encrypted token + numeric ID
    const saveRes = await app.inject({
      method: "POST",
      url: "/api/oauth/threads/connect",
      headers: { "x-studio-secret": "th-sec" },
      payload: { access_token: "threads-secret-token-abc", verify_only: false },
    });
    assert.equal(saveRes.statusCode, 200);
    assert.equal(saveRes.payload.includes("threads-secret-token"), false);

    // Poll publish-threads must decrypt access_token_enc & use numeric 26112233445566
    const pollCreate = await app.inject({
      method: "POST",
      url: "/api/polls",
      headers: { "x-studio-secret": "th-sec" },
      payload: {
        channel_slug: "curionila-3d",
        language: "es",
        question: "Which mechanism next?",
        options: [{ label: "Gears" }, { label: "Springs" }],
        card_image_urls: [],
        youtube_community_copy: "Vote below",
        threads_api_payload: {
          text: "Vote below",
          poll_attachment: { option_a: "Gears", option_b: "Springs" },
        },
      },
    });
    assert.equal(pollCreate.statusCode, 201);
    const pollId = pollCreate.json().id;

    capturedCalls.length = 0;
    const pollPub = await app.inject({
      method: "POST",
      url: `/api/polls/${pollId}/publish-threads`,
      headers: { "x-studio-secret": "th-sec" },
    });
    assert.equal(pollPub.statusCode, 200);
    assert.equal(capturedCalls[0].url, "https://graph.threads.net/v1.0/26112233445566/threads");
    assert.equal(capturedCalls[0].body.access_token, "threads-secret-token-abc");
    const callsAfterPublication = capturedCalls.length;
    const duplicate = await app.inject({
      method: "POST", url: `/api/polls/${pollId}/publish-threads`, headers: { "x-studio-secret": "th-sec" },
    });
    assert.equal(duplicate.statusCode, 200);
    assert.equal(duplicate.json().already_published, true);
    assert.equal(capturedCalls.length, callsAfterPublication);
  } finally {
    globalThis.fetch = origFetch;
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Meta/Threads publishers reject non-numeric asset IDs and openDatabase migrates legacy oauth_tokens", async () => {
  const igErr = await publishInstagramReel({
    igUserId: "@curio_nila",
    videoPublicUrl: "https://example.com/v.mp4",
    caption: "hi",
    accessToken: "tok",
    dryRun: false,
    jobIdStr: "j1",
  });
  assert.equal(igErr.ok, false);

  const fbErr = await publishFacebookReel({
    pageId: "hub:facebook_3d_hub",
    videoPublicUrl: "https://example.com/v.mp4",
    caption: "hi",
    accessToken: "tok",
    dryRun: false,
    jobIdStr: "j2",
  });
  assert.equal(fbErr.ok, false);

  const thErr = await publishThreadsPost({
    threadsUserId: "cmxb2nnkq0001pha5l2t0fjqp",
    caption: "hi",
    accessToken: "tok",
    dryRun: false,
    jobIdStr: "j3",
  });
  assert.equal(thErr.ok, false);

  // Verify legacy DB without remote_account_id upgrades cleanly
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "curionila-mig-"));
  const dbPath = path.join(dir, "legacy.sqlite");
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE oauth_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      account_key TEXT NOT NULL,
      channel_slug TEXT,
      access_token_enc TEXT NOT NULL DEFAULT '',
      refresh_token_enc TEXT NOT NULL DEFAULT '',
      expires_at TEXT,
      scopes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'disconnected',
      last_error TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(provider, account_key)
    );
  `);
  legacy.close();

  const migrated = openDatabase(dbPath, loadConfigs());
  try {
    const cols = migrated.prepare(`PRAGMA table_info(oauth_tokens)`).all() as Array<{ name: string }>;
    assert.ok(cols.some((c) => c.name === "remote_account_id"));
    assert.ok(cols.some((c) => c.name === "remote_account_name"));
  } finally {
    migrated.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("R2 cleanup strictly enforces >=7d final confirmation, rejects partial/pending/failed/dry/source/unrelated keys, and preserves DB history", async () => {
  const { configs, db, dir } = makeTempEnv();
  const baseUrl = "https://pub-test123.r2.dev";
  const now = new Date("2026-12-20T12:00:00Z");
  const eightDaysAgo = new Date(now.getTime() - 8 * 86400 * 1000).toISOString();
  const sixDaysAgo = new Date(now.getTime() - 6 * 86400 * 1000).toISOString();

  const insertJob = db.prepare(`
    INSERT INTO jobs (
      content_id, channel_slug, format, language, title, video_url, cover_url, thumb_b_url, qa_sheets_json,
      video_sha256, script_sha256, qa_passed, status, created_at, updated_at
    ) VALUES (?, ?, 'short', 'pt-BR', ?, ?, ?, ?, ?, ?, 'scr1', 1, ?, ?, ?)
  `);
  const insertPost = db.prepare(`
    INSERT INTO scheduled_posts (
      job_id, content_id, channel_slug, platform, integration_key, publish_at, state, remote_post_id, live_url, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  try {
    // 1. Eligible job (curionila-brasil intended dest: youtube ONLY) confirmed 8d ago -> ALL keys eligible except shared thumb below!
    const rOld = insertJob.run(
      "job-old-confirmed",
      "curionila-brasil",
      "Por que capivaras nadam tão bem?",
      `${baseUrl}/jobs/job-old-confirmed/video.mp4`,
      `${baseUrl}/jobs/job-old-confirmed/cover.png`,
      `${baseUrl}/jobs/shared/thumb.png`,
      JSON.stringify({ sheet: `${baseUrl}/jobs/job-old-confirmed/sheet.png` }),
      "sha_old",
      "published",
      eightDaysAgo,
      eightDaysAgo
    );
    insertPost.run(
      Number(rOld.lastInsertRowid),
      "job-old-confirmed",
      "curionila-brasil",
      "youtube",
      "curionila-brasil:youtube",
      eightDaysAgo,
      "published",
      "realYtId123",
      "https://www.youtube.com/shorts/realYtId123",
      eightDaysAgo,
      eightDaysAgo
    );

    // 2. Job confirmed only 6 days ago -> BLOCKED, and ALSO blocks jobs/shared/thumb.png!
    const rRecent = insertJob.run(
      "job-6d-recent",
      "curionila-brasil",
      "Por que tucanos têm bico grande?",
      `${baseUrl}/jobs/job-6d-recent/video.mp4`,
      `${baseUrl}/jobs/shared/thumb.png`,
      null,
      "{}",
      "sha_6d",
      "published",
      eightDaysAgo,
      sixDaysAgo
    );
    insertPost.run(
      Number(rRecent.lastInsertRowid),
      "job-6d-recent",
      "curionila-brasil",
      "youtube",
      "curionila-brasil:youtube",
      eightDaysAgo,
      "published",
      "realYtRecent",
      "https://www.youtube.com/shorts/realYtRecent",
      eightDaysAgo,
      sixDaysAgo
    );

    // 3. Multi-destination job (curionila-pets -> youtube + facebook + tiktok) where YouTube & FB are 8d old, but TikTok is still manual_tiktok -> BLOCKED!
    const rPartial = insertJob.run(
      "job-partial-tiktok",
      "curionila-pets",
      "¿Por qué tu gato te mira lento?",
      `${baseUrl}/jobs/job-partial-tiktok/video.mp4`,
      null,
      null,
      "{}",
      "sha_part",
      "published",
      eightDaysAgo,
      eightDaysAgo
    );
    const partialId = Number(rPartial.lastInsertRowid);
    insertPost.run(partialId, "job-partial-tiktok", "curionila-pets", "youtube", "curionila-pets:youtube", eightDaysAgo, "published", "yt99", "https://www.youtube.com/shorts/yt99", eightDaysAgo, eightDaysAgo);
    insertPost.run(partialId, "job-partial-tiktok", "curionila-pets", "facebook", "curionila-pets:facebook", eightDaysAgo, "published", "fb99", "https://www.facebook.com/reel/99", eightDaysAgo, eightDaysAgo);
    insertPost.run(partialId, "job-partial-tiktok", "curionila-pets", "tiktok", "hub:tiktok", eightDaysAgo, "manual_tiktok", null, null, eightDaysAgo, eightDaysAgo);

    // 4. Dry-run mock post from 8d ago -> BLOCKED!
    const rDry = insertJob.run(
      "job-dry-mock",
      "curionila-brasil",
      "Mock dry video?",
      `${baseUrl}/jobs/job-dry-mock/video.mp4`,
      null,
      null,
      "{}",
      "sha_dry",
      "published",
      eightDaysAgo,
      eightDaysAgo
    );
    insertPost.run(
      Number(rDry.lastInsertRowid),
      "job-dry-mock",
      "curionila-brasil",
      "youtube",
      "curionila-brasil:youtube",
      eightDaysAgo,
      "published",
      "dry_mock111",
      "https://www.youtube.com/shorts/dry_mock111",
      eightDaysAgo,
      eightDaysAgo
    );

    // 5. Pending review & failed job -> BLOCKED!
    const rPending = insertJob.run(
      "job-pending",
      "curionila-brasil",
      "Pending video?",
      `${baseUrl}/jobs/job-pending/video.mp4`,
      null,
      null,
      "{}",
      "sha_pend",
      "pending_review",
      eightDaysAgo,
      eightDaysAgo
    );
    insertPost.run(
      Number(rPending.lastInsertRowid),
      "job-pending",
      "curionila-brasil",
      "youtube",
      "curionila-brasil:youtube",
      eightDaysAgo,
      "failed",
      null,
      null,
      eightDaysAgo,
      eightDaysAgo
    );

    // 6. Poll packs: one complete >= 8d, one missing YouTube
    db.prepare(`
      INSERT INTO poll_packs (
        channel_slug, language, question, options_json, card_image_urls_json, social_visual_url,
        youtube_community_copy, threads_api_payload_json, threads_post_id, threads_live_url, threads_published_at,
        youtube_marked_posted, youtube_posted_at, created_at
      ) VALUES (?, 'es', ?, '[]', ?, ?, 'copy', '{}', '18001', 'https://www.threads.net/@curio3dlab/post/18001', ?, 1, ?, ?)
    `).run(
      "curionila-3d",
      "Old confirmed poll?",
      JSON.stringify([`${baseUrl}/polls/curionila-3d/w1/card1.png`]),
      `${baseUrl}/polls/curionila-3d/w1/social.png`,
      eightDaysAgo,
      eightDaysAgo,
      eightDaysAgo
    );
    db.prepare(`
      INSERT INTO poll_packs (
        channel_slug, language, question, options_json, card_image_urls_json, social_visual_url,
        youtube_community_copy, threads_api_payload_json, threads_post_id, threads_live_url, threads_published_at,
        youtube_marked_posted, youtube_posted_at, created_at
      ) VALUES (?, 'es', ?, '[]', ?, null, 'copy', '{}', '18002', 'https://www.threads.net/@curio3dlab/post/18002', ?, 0, null, ?)
    `).run(
      "curionila-3d",
      "Incomplete poll?",
      JSON.stringify([`${baseUrl}/polls/curionila-3d/w2/card1.png`]),
      eightDaysAgo,
      eightDaysAgo
    );

    const bucketObjects = [
      { key: "checks/r2-connection-test.txt", size: 45, lastModified: eightDaysAgo },
      { key: "backups/manual-export.json", size: 999, lastModified: eightDaysAgo },
      { key: "jobs/job-old-confirmed/art/scene1.png", size: 5000, lastModified: eightDaysAgo },
      { key: "jobs/job-old-confirmed/raw/source.mov", size: 8000, lastModified: eightDaysAgo },
      { key: "jobs/external-untracked/video.mp4", size: 7000, lastModified: eightDaysAgo },
      { key: "jobs/job-old-confirmed/video.mp4", size: 12000, lastModified: eightDaysAgo },
      { key: "jobs/job-old-confirmed/cover.png", size: 1500, lastModified: eightDaysAgo },
      { key: "jobs/job-old-confirmed/sheet.png", size: 2500, lastModified: eightDaysAgo },
      { key: "jobs/shared/thumb.png", size: 3000, lastModified: eightDaysAgo },
      { key: "jobs/job-6d-recent/video.mp4", size: 4000, lastModified: sixDaysAgo },
      { key: "jobs/job-partial-tiktok/video.mp4", size: 4100, lastModified: eightDaysAgo },
      { key: "jobs/job-dry-mock/video.mp4", size: 4200, lastModified: eightDaysAgo },
      { key: "jobs/job-pending/video.mp4", size: 4300, lastModified: eightDaysAgo },
      { key: "polls/curionila-3d/w1/card1.png", size: 1000, lastModified: eightDaysAgo },
      { key: "polls/curionila-3d/w1/social.png", size: 1200, lastModified: eightDaysAgo },
      { key: "polls/curionila-3d/w2/card1.png", size: 1100, lastModified: eightDaysAgo },
    ];

    const deletedBatches: string[][] = [];
    const mockClient: R2StorageClient = {
      async listObjects() {
        return bucketObjects;
      },
      async deleteObjects(keys) {
        deletedBatches.push([...keys]);
        return { deleted: keys, errors: [] };
      },
    };

    const baseEnv = {
      ...getEnvConfig(),
      dryRun: true,
      r2CleanupMode: "preview" as const,
      r2CleanupRetentionDays: 7,
      r2BucketName: "curionila-media",
      r2PublicBaseUrl: baseUrl,
      r2EndpointUrl: "https://e1.r2.cloudflarestorage.com",
      r2AccessKeyId: "secret-key-id",
      r2SecretAccessKey: "secret-key-val",
    };

    const plan = await evaluateR2CleanupPlan(db, configs, baseEnv, { now, storageClient: mockClient });
    const eligibleKeys = plan.eligible_objects.map((o) => o.key).sort();
    assert.deepEqual(eligibleKeys, [
      "jobs/job-old-confirmed/cover.png",
      "jobs/job-old-confirmed/sheet.png",
      "jobs/job-old-confirmed/video.mp4",
      "polls/curionila-3d/w1/card1.png",
      "polls/curionila-3d/w1/social.png",
    ]);
    assert.equal(plan.eligible_total_bytes, 12000 + 1500 + 2500 + 1000 + 1200);
    assert.equal(plan.preserved_summary.unrelated, 2); // checks/..., backups/...
    assert.equal(plan.preserved_summary.source_asset, 2); // art/, raw/
    assert.equal(plan.preserved_summary.untracked, 1); // external-untracked
    assert.equal(plan.preserved_summary.active_or_recent, 6); // shared, 6d, partial, dry, pending, w2

    // Even if execute=true is requested while DRY_RUN=true or mode=preview, zero deletions occur!
    const blockedRun = await runR2Cleanup(db, configs, baseEnv, {
      now,
      execute: true,
      confirmPermanentDelete: true,
      storageClient: mockClient,
    });
    assert.equal(blockedRun.executed, false);
    assert.equal(blockedRun.deleted_count, 0);
    assert.equal(deletedBatches.length, 0);

    // Only when DRY_RUN=false, mode="delete", and explicit confirmation are ALL set does deletion run:
    const liveDelRun = await runR2Cleanup(
      db,
      configs,
      { ...baseEnv, dryRun: false, r2CleanupMode: "delete" },
      { now, execute: true, confirmPermanentDelete: true, storageClient: mockClient }
    );
    assert.equal(liveDelRun.executed, true);
    assert.equal(liveDelRun.deleted_count, 5);
    assert.equal(deletedBatches[0].sort().join(","), eligibleKeys.join(","));

    // Verify zero publication history rows were deleted and zero secrets leaked into audit/settings
    assert.equal((db.prepare(`SELECT COUNT(*) as c FROM jobs`).get() as { c: number }).c, 5);
    assert.equal((db.prepare(`SELECT COUNT(*) as c FROM scheduled_posts`).get() as { c: number }).c, 7);
    assert.equal((db.prepare(`SELECT COUNT(*) as c FROM poll_packs`).get() as { c: number }).c, 2);
    const auditJson = JSON.stringify(db.prepare(`SELECT * FROM approval_audit`).all());
    assert.equal(auditJson.includes("secret-key"), false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("R2 cleanup daily scheduler runs once per UTC day and /api/storage/r2-cleanup/execute blocks by default", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "curionila-r2api-"));
  let listCalls = 0;
  const mockClient: R2StorageClient = {
    async listObjects() {
      listCalls++;
      return [{ key: "checks/r2-connection-test.txt", size: 45, lastModified: "2026-12-13T02:23:52.000Z" }];
    },
    async deleteObjects() {
      throw new Error("deleteObjects must never be called in preview mode");
    },
  };

  const { app, db, configs, env } = buildServer({
    dbPath: path.join(dir, "r2.sqlite"),
    mediaDir: path.join(dir, "media"),
    dryRun: true,
    enableCron: false,
    studioApiSecret: "r2-sec",
    r2CleanupMode: "preview",
    r2PublicBaseUrl: "https://pub-test.r2.dev",
    r2StorageClient: mockClient,
  });

  try {
    // First /api/cron/tick triggers daily preview cleanup once
    const tick1 = await app.inject({
      method: "GET",
      url: "/api/cron/tick?key=r2-sec",
    });
    assert.equal(tick1.statusCode, 200);
    const b1 = tick1.json();
    assert.equal(b1.r2_cleanup.ran, true);
    assert.equal(b1.r2_cleanup.result.executed, false);
    assert.equal(b1.r2_cleanup.result.plan.preserved_summary.unrelated, 1);
    assert.equal(listCalls, 1);

    // Second tick same UTC day skips redundant listing
    const tick2 = await app.inject({
      method: "GET",
      url: "/api/cron/tick?key=r2-sec",
    });
    assert.equal(tick2.statusCode, 200);
    assert.equal(tick2.json().r2_cleanup.skipped, true);
    assert.equal(listCalls, 1);

    // Next UTC day runs again cleanly
    const tomorrow = new Date(Date.now() + 86400 * 1000);
    const nextRun = await runDailyR2CleanupIfDue(db, configs, env, { now: tomorrow, storageClient: mockClient });
    assert.equal(nextRun.ran, true);
    assert.equal(listCalls, 2);

    // /api/storage/r2-cleanup/execute MUST reject with 403 while preview-only
    const execBlock = await app.inject({
      method: "POST",
      url: "/api/storage/r2-cleanup/execute",
      headers: { "x-studio-secret": "r2-sec" },
      payload: { confirm_permanent_delete: true },
    });
    assert.equal(execBlock.statusCode, 403);

    const statusRes = await app.inject({
      method: "GET",
      url: "/api/storage/r2-cleanup/status",
      headers: { "x-studio-secret": "r2-sec" },
    });
    assert.equal(statusRes.statusCode, 200);
    assert.equal(statusRes.json().mode, "preview");
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("R2 free-tier budget telemetry, cap clamping, and preview-mode safety", async () => {
  const prevHardCap = process.env.R2_HARD_STORAGE_LIMIT_BYTES;
  const prevWarnCap = process.env.R2_WARN_STORAGE_LIMIT_BYTES;
  try {
    process.env.R2_HARD_STORAGE_LIMIT_BYTES = "25000000000";
    const clampedEnv = getEnvConfig();
    assert.equal(clampedEnv.r2HardCapStorageBytes, 9_000_000_000);
  } finally {
    if (prevHardCap === undefined) delete process.env.R2_HARD_STORAGE_LIMIT_BYTES;
    else process.env.R2_HARD_STORAGE_LIMIT_BYTES = prevHardCap;
    if (prevWarnCap === undefined) delete process.env.R2_WARN_STORAGE_LIMIT_BYTES;
    else process.env.R2_WARN_STORAGE_LIMIT_BYTES = prevWarnCap;
  }

  const { configs, db, dir } = makeTempEnv();
  const baseUrl = "https://pub-budget-test.r2.dev";
  const now = new Date("2026-12-20T12:00:00Z");
  const eightDaysAgo = new Date(now.getTime() - 8 * 86400 * 1000).toISOString();

  try {
    const rOld = db
      .prepare(
        `INSERT INTO jobs (
          content_id, channel_slug, format, language, title, video_url, cover_url, thumb_b_url, qa_sheets_json,
          video_sha256, script_sha256, qa_passed, status, created_at, updated_at
        ) VALUES ('job-budget-old', 'curionila-brasil', 'short', 'pt-BR', 'Budget test?', ?, null, null, '{}', 'sha_b1', 'scr_b1', 1, 'published', ?, ?)`
      )
      .run(`${baseUrl}/jobs/job-budget-old/video.mp4`, eightDaysAgo, eightDaysAgo);

    db.prepare(
      `INSERT INTO scheduled_posts (
        job_id, content_id, channel_slug, platform, integration_key, publish_at, state, remote_post_id, live_url, created_at, updated_at
      ) VALUES (?, 'job-budget-old', 'curionila-brasil', 'youtube', 'curionila-brasil:youtube', ?, 'published', 'ytBudget1', 'https://www.youtube.com/shorts/ytBudget1', ?, ?)`
    ).run(Number(rOld.lastInsertRowid), eightDaysAgo, eightDaysAgo, eightDaysAgo);

    const baseEnv = {
      ...getEnvConfig(),
      dryRun: true,
      r2CleanupMode: "preview" as const,
      r2CleanupRetentionDays: 7,
      r2BucketName: "curionila-media",
      r2PublicBaseUrl: baseUrl,
      r2EndpointUrl: "https://e1.r2.cloudflarestorage.com",
      r2AccessKeyId: "dummy-id",
      r2SecretAccessKey: "dummy-secret",
      r2FreeLimitBytes: 10_000_000_000,
      r2WarnStorageBytes: 7_000_000_000,
      r2HardCapStorageBytes: 8_500_000_000,
    };

    let deleteCalls = 0;
    const makeClient = (objects: Array<{ key: string; size: number; lastModified: string }>): R2StorageClient => ({
      async listObjects() {
        return objects;
      },
      async deleteObjects() {
        deleteCalls++;
        return { deleted: [], errors: [] };
      },
    });

    const okPlan = await evaluateR2CleanupPlan(db, configs, baseEnv, {
      now,
      storageClient: makeClient([{ key: "checks/r2-connection-test.txt", size: 45, lastModified: eightDaysAgo }]),
    });
    assert.equal(okPlan.free_tier_budget.status, "ok");
    assert.equal(okPlan.free_tier_budget.remaining_before_hard_cap_bytes, 8_500_000_000 - 45);

    const warnPlan = await evaluateR2CleanupPlan(db, configs, baseEnv, {
      now,
      storageClient: makeClient([{ key: "checks/warn.bin", size: 7_500_000_000, lastModified: eightDaysAgo }]),
    });
    assert.equal(warnPlan.free_tier_budget.status, "warning");

    const hardCapClient = makeClient([
      { key: "jobs/job-budget-old/video.mp4", size: 2_000_000_000, lastModified: eightDaysAgo },
      { key: "checks/other.bin", size: 6_600_000_000, lastModified: eightDaysAgo },
    ]);
    const capPlan = await evaluateR2CleanupPlan(db, configs, baseEnv, {
      now,
      storageClient: hardCapClient,
    });
    assert.equal(capPlan.free_tier_budget.status, "hard_cap_reached");
    assert.equal(capPlan.free_tier_budget.remaining_before_hard_cap_bytes, 0);
    assert.equal(capPlan.free_tier_budget.reclaimable_bytes, 2_000_000_000);
    assert.equal(capPlan.free_tier_budget.projected_after_cleanup_bytes, 6_600_000_000);

    const runRes = await runR2Cleanup(db, configs, baseEnv, {
      now,
      execute: true,
      confirmPermanentDelete: true,
      storageClient: hardCapClient,
    });
    assert.equal(runRes.executed, false);
    assert.equal(runRes.deleted_count, 0);
    assert.equal(deleteCalls, 0);

    const status = getR2CleanupStatus(db, baseEnv);
    assert.deepEqual(status.free_tier_limits, {
      storage_free_limit_bytes: 10_000_000_000,
      storage_warn_bytes: 7_000_000_000,
      storage_hard_cap_bytes: 8_500_000_000,
    });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Multi-platform fan-out protects the YouTube-only channel, respects short_only & connected mirrors, and guards R2 cleanup", async () => {
  const { configs, db, dir } = makeTempEnv();
  const prevBskyH = process.env.BLUESKY_HANDLE;
  const prevBskyP = process.env.BLUESKY_APP_PASSWORD;
  delete process.env.BLUESKY_HANDLE;
  delete process.env.BLUESKY_APP_PASSWORD;

  const insertJob = db.prepare(`
    INSERT INTO jobs (
      content_id, channel_slug, format, language, title, video_url,
      video_sha256, script_sha256, qa_passed, status, created_at, updated_at
    ) VALUES (?, ?, ?, 'en-US', ?, ?, ?, 'scr_m', 1, 'scheduled', ?, ?)
  `);

  const now = new Date("2026-12-20T12:00:00Z");
  const nowIso = now.toISOString();
  const eightDaysAgo = new Date(now.getTime() - 8 * 86400 * 1000).toISOString();
  const futurePub = new Date(now.getTime() + 3 * 3600 * 1000);

  try {
    // 1. All 12 channels have all 6 platforms configured
    const expectedPlatforms = ["bluesky", "facebook", "instagram", "threads", "tiktok", "youtube"];
    const allChannels = Object.values(configs.channelsFile.channels);
    assert.equal(allChannels.length, 13);
    for (const ch of allChannels) {
      assert.deepEqual(Object.keys(ch.destinations).sort(), ch.slug === "a-little-forward" ? ["youtube"] : expectedPlatforms);
    }

    // 2. voxelwhy 9:16 Short -> all 6 platforms scheduled with expected integration keys
    const jVoxel = Number(
      insertJob.run("voxel-short-1", "voxelwhy", "short", "Voxel test?", "https://pub-m.r2.dev/jobs/v1/v.mp4", "shav1", nowIso, nowIso).lastInsertRowid
    );
    const schedVoxel = scheduleJobDestinations(db, configs, {
      jobId: jVoxel,
      contentId: "voxel-short-1",
      channelSlug: "voxelwhy",
      publishAt: futurePub,
      format: "short",
      skipDisconnectedMirrors: false,
    });
    assert.equal(schedVoxel.length, 6);
    const voxelKeys = Object.fromEntries(
      (
        db.prepare(`SELECT platform, integration_key FROM scheduled_posts WHERE job_id = ?`).all(jVoxel) as Array<{
          platform: string;
          integration_key: string;
        }>
      ).map((r) => [r.platform, r.integration_key])
    );
    assert.deepEqual(voxelKeys, {
      youtube: "voxelwhy:youtube",
      facebook: "hub:facebook_3d_hub",
      instagram: "curionila-main:instagram",
      threads: "hub:threads",
      bluesky: "hub:bluesky",
      tiktok: "hub:tiktok",
    });

    // 3. curionila-brasil 9:16 Short shares curionila-main:facebook and curionila-main:instagram
    const jBrasil = Number(
      insertJob.run("br-short-1", "curionila-brasil", "short", "Capivara?", "https://pub-m.r2.dev/jobs/b1/v.mp4", "shab1", nowIso, nowIso).lastInsertRowid
    );
    scheduleJobDestinations(db, configs, {
      jobId: jBrasil,
      contentId: "br-short-1",
      channelSlug: "curionila-brasil",
      publishAt: futurePub,
      format: "short",
      skipDisconnectedMirrors: false,
    });
    const brasilKeys = Object.fromEntries(
      (
        db.prepare(`SELECT platform, integration_key FROM scheduled_posts WHERE job_id = ?`).all(jBrasil) as Array<{
          platform: string;
          integration_key: string;
        }>
      ).map((r) => [r.platform, r.integration_key])
    );
    assert.equal(brasilKeys.facebook, "curionila-main:facebook");
    assert.equal(brasilKeys.instagram, "curionila-main:instagram");

    // 4. briefframe-docs 16:9 Long-Form skips short_only platforms (instagram, tiktok)
    const jLong = Number(
      insertJob.run("bf-long-1", "briefframe-docs", "long", "Cables?", "https://pub-m.r2.dev/jobs/l1/v.mp4", "shal1", nowIso, nowIso).lastInsertRowid
    );
    const schedLong = scheduleJobDestinations(db, configs, {
      jobId: jLong,
      contentId: "bf-long-1",
      channelSlug: "briefframe-docs",
      publishAt: futurePub,
      format: "long",
      skipDisconnectedMirrors: false,
    });
    assert.deepEqual(
      schedLong.map((s) => s.platform).sort(),
      ["bluesky", "facebook", "threads", "youtube"]
    );

    // 5. Live mirror filtering (skipDisconnectedMirrors: true) skips disconnected bluesky while keeping connected mirrors
    const markConn = db.prepare(`UPDATE oauth_tokens SET status = 'connected', updated_at = ? WHERE account_key = ?`);
    for (const k of ["voxelwhy:youtube", "hub:facebook_3d_hub", "curionila-main:instagram", "hub:threads"]) {
      markConn.run(nowIso, k);
    }
    const jLive = Number(
      insertJob.run("voxel-live-1", "voxelwhy", "short", "Live fanout?", "https://pub-m.r2.dev/jobs/v2/v.mp4", "shav2", nowIso, nowIso).lastInsertRowid
    );
    const schedLive = scheduleJobDestinations(db, configs, {
      jobId: jLive,
      contentId: "voxel-live-1",
      channelSlug: "voxelwhy",
      publishAt: futurePub,
      format: "short",
      skipDisconnectedMirrors: true,
    });
    assert.deepEqual(
      schedLive.map((s) => s.platform).sort(),
      ["facebook", "instagram", "threads", "tiktok", "youtube"]
    );

    // 6. R2 cleanup blocks a 9:16 Short when a connected mirror (instagram) has not published yet
    const jCleanBlock = Number(
      db
        .prepare(
          `INSERT INTO jobs (
            content_id, channel_slug, format, language, title, video_url,
            video_sha256, script_sha256, qa_passed, status, created_at, updated_at
          ) VALUES ('job-missing-ig', 'curionila-brasil', 'short', 'pt-BR', 'Missing IG?', 'https://pub-m.r2.dev/jobs/job-missing-ig/video.mp4', 'sha_mig', 'scr_mig', 1, 'published', ?, ?)`
        )
        .run(eightDaysAgo, eightDaysAgo).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO scheduled_posts (
        job_id, content_id, channel_slug, platform, integration_key, publish_at, state, remote_post_id, live_url, created_at, updated_at
      ) VALUES (?, 'job-missing-ig', 'curionila-brasil', 'youtube', 'curionila-brasil:youtube', ?, 'published', 'ytMig1', 'https://www.youtube.com/shorts/ytMig1', ?, ?)`
    ).run(jCleanBlock, eightDaysAgo, eightDaysAgo, eightDaysAgo);

    const mockClient: R2StorageClient = {
      async listObjects() {
        return [{ key: "jobs/job-missing-ig/video.mp4", size: 5000, lastModified: eightDaysAgo }];
      },
      async deleteObjects() {
        return { deleted: [], errors: [] };
      },
    };
    const cleanupPlan = await evaluateR2CleanupPlan(
      db,
      configs,
      {
        ...getEnvConfig(),
        dryRun: true,
        r2CleanupMode: "preview",
        r2CleanupRetentionDays: 7,
        r2PublicBaseUrl: "https://pub-m.r2.dev",
        r2BucketName: "curionila-media",
        r2EndpointUrl: "https://e1.r2.cloudflarestorage.com",
        r2AccessKeyId: "dummy-id",
        r2SecretAccessKey: "dummy-sec",
      },
      { now, storageClient: mockClient }
    );
    assert.equal(cleanupPlan.eligible_count, 0);
    assert.equal(cleanupPlan.preserved_summary.active_or_recent, 1);
    assert.ok(
      cleanupPlan.preserved_samples.active_or_recent.some((s) => s.reason === "missing_intended_destination:instagram")
    );
  } finally {
    if (prevBskyH !== undefined) process.env.BLUESKY_HANDLE = prevBskyH;
    if (prevBskyP !== undefined) process.env.BLUESKY_APP_PASSWORD = prevBskyP;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Meta /connect with long-lived exchange resolves IG via direct page fallback, verifies debug_token expiry, and rejects mismatched IG handle", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "curionila-meta-fallback-"));
  const origFetch = globalThis.fetch;
  const prevAppId = process.env.META_APP_ID;
  const prevAppSecret = process.env.META_APP_SECRET;
  process.env.META_APP_ID = "2098118924221538";
  process.env.META_APP_SECRET = "test-meta-secret";

  let igUsername = "curio_nila";
  globalThis.fetch = (async (input: any) => {
    const u = String(input);
    if (u.includes("/oauth/access_token")) {
      return new Response(JSON.stringify({ access_token: "long-lived-user-tok" }), { status: 200 });
    }
    if (u.includes("/me?fields=id,name")) {
      return new Response(JSON.stringify({ id: "99887766", name: "Owner" }), { status: 200 });
    }
    if (u.includes("/me/permissions")) {
      return new Response(
        JSON.stringify({
          data: [
            { permission: "pages_show_list", status: "granted" },
            { permission: "pages_read_engagement", status: "granted" },
            { permission: "pages_manage_posts", status: "granted" },
            { permission: "instagram_basic", status: "granted" },
            { permission: "instagram_content_publish", status: "granted" },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("/me/accounts")) {
      return new Response(
        JSON.stringify({
          data: [
            { id: "61597448902045", name: "Curio 3D Lab", access_token: "page-tok-3d", tasks: ["MANAGE", "CREATE_CONTENT"] },
            { id: "61597130518572", name: "CurioNila", access_token: "page-tok-main", tasks: ["MANAGE", "CREATE_CONTENT"] },
            { id: "61597115224422", name: "CurioNila Pets", access_token: "page-tok-pets", tasks: ["MANAGE", "CREATE_CONTENT"] },
            { id: "61597999999999", name: "Mazhavara Stories", access_token: "page-tok-mazha", tasks: ["MANAGE", "CREATE_CONTENT"] },
          ],
        }),
        { status: 200 }
      );
    }
    if (u.includes("/61597130518572?fields=instagram_business_account")) {
      return new Response(
        JSON.stringify({ id: "61597130518572", connected_instagram_account: { id: "17841465509081382" } }),
        { status: 200 }
      );
    }
    if (u.includes("?fields=instagram_business_account")) {
      return new Response(JSON.stringify({ id: "page-no-ig" }), { status: 200 });
    }
    if (u.includes("/17841465509081382?fields=id,username")) {
      return new Response(JSON.stringify({ id: "17841465509081382", username: igUsername }), { status: 200 });
    }
    if (u.includes("/debug_token")) {
      const tok = new URL(u).searchParams.get("input_token") || "";
      if (tok.startsWith("page-tok-")) {
        return new Response(
          JSON.stringify({
            data: { app_id: "2098118924221538", is_valid: true, expires_at: 0, data_access_expires_at: 0, type: "PAGE" },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          data: {
            app_id: "2098118924221538",
            is_valid: true,
            expires_at: 1802000000,
            data_access_expires_at: 1802000000,
            type: "USER",
          },
        }),
        { status: 200 }
      );
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  }) as typeof fetch;

  const encKey = "0123456789abcdef0123456789abcdef";
  const dbPath = path.join(dir, "meta-fallback.sqlite");
  const { app, db } = buildServer({
    dbPath,
    mediaDir: path.join(dir, "media"),
    dryRun: true,
    enableCron: false,
    studioApiSecret: "meta-sec-fallback",
    tokenEncryptionKey: encKey,
  });

  try {
    const connRes = await app.inject({
      method: "POST",
      url: "/api/oauth/meta/connect",
      headers: { "x-studio-secret": "meta-sec-fallback" },
      payload: { access_token: "short-user-tok", confirm: true },
    });
    assert.equal(connRes.statusCode, 200);
    const conn = connRes.json();
    assert.equal(conn.exchange.attempted, true);
    assert.equal(conn.exchange.ok, true);
    assert.equal(conn.connected.length, 5);
    assert.equal(conn.missing.length, 0);
    assert.equal(connRes.payload.includes("short-user-tok"), false);
    assert.equal(connRes.payload.includes("long-lived-user-tok"), false);
    assert.equal(connRes.payload.includes("page-tok-"), false);

    const igRow = db
      .prepare(
        `SELECT remote_account_id, remote_account_name, expires_at, access_token_enc FROM oauth_tokens WHERE account_key = 'curionila-main:instagram'`
      )
      .get() as { remote_account_id: string; remote_account_name: string; expires_at: string | null; access_token_enc: string };
    assert.equal(igRow.remote_account_id, "17841465509081382");
    assert.equal(igRow.remote_account_name, "@curio_nila");
    assert.equal(igRow.expires_at, new Date(1802000000 * 1000).toISOString());
    assert.equal(decryptToken(igRow.access_token_enc, encKey), "long-lived-user-tok");

    for (const fbKey of [
      "curionila-main:facebook",
      "curionila-pets:facebook",
      "hub:facebook_3d_hub",
      "mazhavara-stories:facebook",
    ]) {
      const fbRow = db
        .prepare(`SELECT expires_at FROM oauth_tokens WHERE account_key = ?`)
        .get(fbKey) as { expires_at: string | null };
      assert.equal(fbRow.expires_at, null);
    }

    // Mismatched IG handle during /connect must reject overwriting the verified IG row
    igUsername = "wrong_handle";
    const badRes = await app.inject({
      method: "POST",
      url: "/api/oauth/meta/connect",
      headers: { "x-studio-secret": "meta-sec-fallback" },
      payload: { access_token: "short-user-tok-2", confirm: true },
    });
    assert.equal(badRes.statusCode, 200);
    const bad = badRes.json();
    assert.ok(bad.missing.some((m: string) => m.includes("curionila-main:instagram")));

    const igAfter = db
      .prepare(`SELECT remote_account_id, remote_account_name FROM oauth_tokens WHERE account_key = 'curionila-main:instagram'`)
      .get() as { remote_account_id: string; remote_account_name: string };
    assert.equal(igAfter.remote_account_id, "17841465509081382");
    assert.equal(igAfter.remote_account_name, "@curio_nila");
  } finally {
    globalThis.fetch = origFetch;
    if (prevAppId === undefined) delete process.env.META_APP_ID;
    else process.env.META_APP_ID = prevAppId;
    if (prevAppSecret === undefined) delete process.env.META_APP_SECRET;
    else process.env.META_APP_SECRET = prevAppSecret;
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveYouTubeMediaStream converts HTTPS Web ReadableStream into a pipeable Node Readable stream", async () => {
  const origFetch = globalThis.fetch;
  const payloadBytes = Buffer.from("fake-mp4-r2-stream-bytes-0123456789");

  globalThis.fetch = (async () => {
    const webStream = new ReadableStream({
      start(controller) {
        controller.enqueue(payloadBytes.subarray(0, 12));
        controller.enqueue(payloadBytes.subarray(12));
        controller.close();
      },
    });
    return new Response(webStream, { status: 200 });
  }) as typeof fetch;

  try {
    const resolved = await resolveYouTubeMediaStream("https://pub.example.r2.dev/jobs/ep1/video.mp4", os.tmpdir());
    assert.equal(resolved.error, undefined);
    assert.ok(resolved.stream);
    assert.equal(typeof (resolved.stream as any).pipe, "function");

    const chunks: Buffer[] = [];
    for await (const chunk of resolved.stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    assert.deepEqual(Buffer.concat(chunks), payloadBytes);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Dashboard serves R2 quota meter (read-only) and R2 status/preview routes report quota & 502 failures cleanly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "curionila-r2-ui-"));
  let deleteCalls = 0;
  let shouldFail = false;

  const mockR2: R2StorageClient = {
    async listObjects() {
      if (shouldFail) {
        const err = new Error("R2 S3 ListObjectsV2 timed out");
        err.name = "TimeoutError";
        throw err;
      }
      return [
        { key: "jobs/ep1/video.mp4", size: 100_000_000, lastModified: "2026-12-12T10:00:00.000Z" },
        { key: "jobs/ep1/cover.png", size: 57_930_000, lastModified: "2026-12-12T10:00:05.000Z" },
      ];
    },
    async deleteObjects() {
      deleteCalls++;
      return { deleted: [], errors: [] };
    },
  };

  const { app } = buildServer({
    dbPath: path.join(dir, "r2ui.sqlite"),
    mediaDir: path.join(dir, "media"),
    dryRun: true,
    enableCron: false,
    r2CleanupMode: "preview",
    studioApiSecret: "r2-ui-sec",
    r2StorageClient: mockR2,
  });

  try {
    const htmlRes = await app.inject({ method: "GET", url: "/" });
    assert.equal(htmlRes.statusCode, 200);
    assert.ok(htmlRes.payload.includes('id="stat-r2-quota"'));
    assert.ok(htmlRes.payload.includes('id="r2-quota-card"'));
    assert.ok(htmlRes.payload.includes('id="r2-meter-fill"'));
    assert.ok(htmlRes.payload.includes('id="r2-refresh-btn"'));
    assert.equal(htmlRes.payload.includes("/api/storage/r2-cleanup/execute"), false);

    const jsRes = await app.inject({ method: "GET", url: "/app.js" });
    assert.equal(jsRes.statusCode, 200);
    assert.ok(jsRes.payload.includes("/api/storage/r2-cleanup/status"));
    assert.ok(jsRes.payload.includes("/api/storage/r2-cleanup/status?live=1"));
    assert.equal(jsRes.payload.includes("/api/storage/r2-cleanup/execute"), false);

    const headers = { "x-studio-secret": "r2-ui-sec" };
    const initStatusRes = await app.inject({ method: "GET", url: "/api/storage/r2-cleanup/status", headers });
    assert.equal(initStatusRes.statusCode, 200);
    const initStatus = initStatusRes.json();
    assert.equal(initStatus.last_report, null);
    assert.equal(initStatus.mode, "preview");

    const liveStatusRes = await app.inject({ method: "GET", url: "/api/storage/r2-cleanup/status?live=1", headers });
    assert.equal(liveStatusRes.statusCode, 200);
    const liveStatus = liveStatusRes.json();
    assert.equal(liveStatus.last_report.executed, false);
    assert.equal(liveStatus.last_report.deleted_count, 0);
    assert.equal(liveStatus.last_report.plan.r2_live_listed, true);
    assert.equal(liveStatus.last_report.plan.total_bucket_objects, 2);
    assert.equal(liveStatus.last_report.plan.total_bucket_bytes, 157_930_000);
    assert.equal(liveStatus.last_report.plan.free_tier_budget.status, "ok");
    assert.equal(deleteCalls, 0);

    const previewRes = await app.inject({ method: "POST", url: "/api/storage/r2-cleanup/preview", headers });
    assert.equal(previewRes.statusCode, 200);
    const preview = previewRes.json();
    assert.equal(preview.executed, false);
    assert.equal(preview.deleted_count, 0);
    assert.equal(preview.plan.r2_live_listed, true);
    assert.equal(preview.plan.total_bucket_objects, 2);
    assert.equal(preview.plan.total_bucket_bytes, 157_930_000);
    assert.equal(preview.plan.free_tier_budget.status, "ok");
    assert.equal(deleteCalls, 0);

    const cachedStatusRes = await app.inject({ method: "GET", url: "/api/storage/r2-cleanup/status", headers });
    assert.equal(cachedStatusRes.statusCode, 200);
    const cached = cachedStatusRes.json();
    assert.equal(cached.last_report.plan.total_bucket_bytes, 157_930_000);
    assert.equal(cached.last_report.plan.free_tier_budget.status, "ok");

    shouldFail = true;
    const liveErrRes = await app.inject({ method: "GET", url: "/api/storage/r2-cleanup/status?live=1", headers });
    assert.equal(liveErrRes.statusCode, 502);
    assert.match(liveErrRes.json().error, /^R2 live preview failed: TimeoutError:/);

    const errRes = await app.inject({ method: "POST", url: "/api/storage/r2-cleanup/preview", headers });
    assert.equal(errRes.statusCode, 502);
    const errBody = errRes.json();
    assert.match(errBody.error, /^R2 live preview failed: TimeoutError:/);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("Bluesky distinguishes absent server settings from unverified configuration without leaking credentials", async () => {
  const { db, dir, dbPath, mediaDir } = makeTempEnv();
  db.close();
  const oldHandle = process.env.BLUESKY_HANDLE;
  const oldPassword = process.env.BLUESKY_APP_PASSWORD;
  const { app } = buildServer({ dbPath, mediaDir, enableCron: false, studioApiSecret: "test-auth" });
  async function status() {
    const res = await app.inject({ method: "GET", url: "/api/channels", headers: { "x-studio-secret": "test-auth" } });
    assert.equal(res.statusCode, 200);
    assert.doesNotMatch(res.body, /fixture-app-password|fixture-handle/);
    return res.json().channels.find((c: any) => c.slug === "maestro-nilo").destinations.find((d: any) => d.platform === "bluesky");
  }
  try {
    delete process.env.BLUESKY_HANDLE;
    delete process.env.BLUESKY_APP_PASSWORD;
    assert.equal((await status()).status, "configuration_missing");
    process.env.BLUESKY_HANDLE = "fixture-handle.bsky.social";
    assert.equal((await status()).status, "configuration_missing");
    process.env.BLUESKY_APP_PASSWORD = "fixture-app-password";
    const configured = await status();
    assert.equal(configured.status, "configured_unverified");
    assert.equal(configured.shared, true);
    assert.match(configured.detail, /not a video upload/);
  } finally {
    if (oldHandle === undefined) delete process.env.BLUESKY_HANDLE; else process.env.BLUESKY_HANDLE = oldHandle;
    if (oldPassword === undefined) delete process.env.BLUESKY_APP_PASSWORD; else process.env.BLUESKY_APP_PASSWORD = oldPassword;
    await app.close();
    fs.rmSync(dir, { force: true, recursive: true });
  }
});


test("Shared Bluesky connection verifies the configured identity and stores only the encrypted app password", async () => {
  const { db, dir, dbPath, mediaDir } = makeTempEnv();
  db.close();
  const { app, db: serverDb } = buildServer({ dbPath, mediaDir, enableCron: false, dryRun: false,
    studioApiSecret: "test-auth", tokenEncryptionKey: "test-key" });
  const { app: unsecuredApp } = buildServer({ mediaDir, dbPath: path.join(dir, "unsecured.sqlite"),
    enableCron: false, dryRun: false, studioApiSecret: "test-auth", tokenEncryptionKey: "" });
  const originalFetch = globalThis.fetch;
  const expected = "curio3dlab.bsky.social";
  const appPassword = "abcd-efgh-ijkl-mnop";
  let returnedHandle = "wrong.bsky.social";
  let calls = 0;
  globalThis.fetch = (async (url: string, opts?: RequestInit) => {
    calls++;
    assert.equal(url, "https://bsky.social/xrpc/com.atproto.server.createSession");
    assert.equal(opts?.method, "POST");
    assert.equal(opts?.redirect, "error");
    assert.deepEqual(JSON.parse(String(opts?.body)), { identifier: expected, password: appPassword });
    return Response.json({ handle: returnedHandle, did: "did:plc:expected", accessJwt: "fake-session-token" });
  }) as typeof fetch;
  try {
    function request(target: typeof app, headers: Record<string, string> = { "x-studio-secret": "test-auth" }) {
      return target.inject({ method: "POST", url: "/api/oauth/bluesky/connect", headers, payload: { app_password: appPassword } });
    }
    assert.equal((await request(app, {})).statusCode, 401);
    assert.equal((await request(unsecuredApp)).statusCode, 503);
    assert.equal(calls, 0);
    assert.equal((await request(app)).statusCode, 409);
    const token = () => serverDb.prepare("SELECT access_token_enc, status FROM oauth_tokens WHERE account_key = ?").get("hub:bluesky") as {access_token_enc:string;status:string};
    assert.notEqual(token().status, "connected");
    returnedHandle = expected;
    const result = await request(app);
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.json(), { ok: true, handle: expected });
    assert.equal(result.headers["cache-control"], "no-store");
    assert.match(token().access_token_enc, /^enc:v1:/);
    assert.equal(decryptToken(token().access_token_enc, "test-key"), appPassword);
    const channels = await app.inject({ url: "/api/channels", headers: { "x-studio-secret": "test-auth" } });
    const bsky = channels.json().channels.find((c: any) => c.slug === "maestro-nilo").destinations.find((d: any) => d.platform === "bluesky");
    assert.equal(bsky.status, "connected");
    assert.doesNotMatch(channels.body, /abcd-efgh-ijkl-mnop|fake-session-token/);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    await unsecuredApp.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
