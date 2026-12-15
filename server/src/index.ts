import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import cron from "node-cron";
import { getEnvConfig, loadConfigs } from "./config.js";
import { openDatabase } from "./db/database.js";
import { registerApiRoutes } from "./routes/api.js";
import { createYouTubeAnalyticsCollector } from "./services/youtubeAnalytics.js";
import { checkAndRefreshTokens } from "./services/oauthMonitor.js";
import { runQueueTick } from "./services/queueWorker.js";
import { R2StorageClient, runDailyR2CleanupIfDue } from "./services/r2Cleanup.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function buildServer(
  overrides: {
    dbPath?: string;
    mediaDir?: string;
    dryRun?: boolean;
    enableCron?: boolean;
    studioApiSecret?: string;
    tokenEncryptionKey?: string;
    r2CleanupMode?: "preview" | "delete";
    r2PublicBaseUrl?: string;
    r2StorageClient?: R2StorageClient | null;
  } = {}
) {
  const configs = loadConfigs();
  const baseEnv = getEnvConfig();
  const env = {
    ...baseEnv,
    dbPath: overrides.dbPath ?? baseEnv.dbPath,
    mediaDir: overrides.mediaDir ?? baseEnv.mediaDir,
    dryRun: overrides.dryRun ?? baseEnv.dryRun,
    studioApiSecret: overrides.studioApiSecret ?? baseEnv.studioApiSecret,
    tokenEncryptionKey: overrides.tokenEncryptionKey ?? baseEnv.tokenEncryptionKey,
    r2CleanupMode: overrides.r2CleanupMode ?? baseEnv.r2CleanupMode,
    r2PublicBaseUrl: overrides.r2PublicBaseUrl ?? baseEnv.r2PublicBaseUrl,
  };

  fs.mkdirSync(env.mediaDir, { recursive: true });
  const db = openDatabase(env.dbPath, configs);

  const app = Fastify({ logger: false, trustProxy: true });
  app.register(fastifyMultipart, { limits: { fileSize: 1024 * 1024 * 1024 } });

  // Serve rendered local media when R2 is not configured
  app.register(fastifyStatic, {
    root: env.mediaDir,
    prefix: "/media/",
    decorateReply: false,
  });

  // Serve dashboard static frontend
  const publicDir = path.resolve(__dirname, "../public");
  fs.mkdirSync(publicDir, { recursive: true });
  app.register(fastifyStatic, {
    root: publicDir,
    prefix: "/",
  });

  const scanYouTubeAnalytics = createYouTubeAnalyticsCollector(db, configs, env);
  const runBlueskyShares = registerApiRoutes(app, db, configs, env, { r2StorageClient: overrides.r2StorageClient, scanYouTubeAnalytics });

  const tasks: cron.ScheduledTask[] = [];
  const enableCron = overrides.enableCron ?? env.enableInternalCron;
  // Read-only; not tied to the publishing worker or global publication pause.
  if (overrides.enableCron !== false && env.studioApiSecret && !env.dryRun) {
    tasks.push(cron.schedule("7,37 * * * *", () => {
      void scanYouTubeAnalytics().catch(() => console.warn("YouTube analytics scan failed"));
    }));
  }
  if (enableCron) {
    tasks.push(
      cron.schedule("*/5 * * * *", () => {
        void runBlueskyShares().catch(() => console.warn("Native Bluesky share scan failed"));
        void runQueueTick(db, configs, {
          mediaDir: env.mediaDir,
          dryRun: env.dryRun,
          tokenEncryptionKey: env.tokenEncryptionKey,
          alertWebhookUrl: env.alertWebhookUrl,
        });
      })
    );
    tasks.push(
      cron.schedule("*/30 * * * *", () => {
        void checkAndRefreshTokens(db, {
          encryptionKey: env.tokenEncryptionKey,
          webhookUrl: env.alertWebhookUrl,
          dryRun: env.dryRun,
        });
      })
    );
    tasks.push(
      cron.schedule("15 3 * * *", () => {
        void runDailyR2CleanupIfDue(db, configs, env, {
          storageClient: overrides.r2StorageClient,
        });
      })
    );
  }

  app.addHook("onClose", async () => {
    for (const t of tasks) t.stop();
    db.close();
  });

  return { app, db, configs, env };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { app, env } = buildServer();
  app.listen({ port: env.port, host: env.host }).then(() => {
    console.log(`CurioNila Studio Server listening on http://${env.host}:${env.port} (DRY_RUN=${env.dryRun})`);
  });
}
