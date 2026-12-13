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
import { checkAndRefreshTokens } from "./services/oauthMonitor.js";
import { runQueueTick } from "./services/queueWorker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function buildServer(
  overrides: { dbPath?: string; mediaDir?: string; dryRun?: boolean; enableCron?: boolean; studioApiSecret?: string; tokenEncryptionKey?: string } = {}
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

  registerApiRoutes(app, db, configs, env);

  const tasks: cron.ScheduledTask[] = [];
  const enableCron = overrides.enableCron ?? env.enableInternalCron;
  if (enableCron) {
    tasks.push(
      cron.schedule("*/5 * * * *", () => {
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
