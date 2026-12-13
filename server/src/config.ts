import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function resolveProjectRoot(): string {
  if (process.env.CURIONILA_ROOT && fs.existsSync(path.join(process.env.CURIONILA_ROOT, "config", "channels.json"))) {
    return path.resolve(process.env.CURIONILA_ROOT);
  }
  const candidates = [
    path.resolve(__dirname, ".."),
    path.resolve(__dirname, "../.."),
    path.resolve(process.cwd(), ".."),
    process.cwd(),
    "/home/antigravity/curionila-studio",
  ];
  for (const cand of candidates) {
    if (fs.existsSync(path.join(cand, "config", "channels.json"))) {
      return cand;
    }
  }
  return path.resolve(__dirname, "../..");
}

export function resolveDefaultDataDir(projectRoot: string): string {
  const norm = projectRoot.replace(/\\/g, "/");
  const hbIdx = norm.indexOf("/hbuilds/");
  if (hbIdx !== -1) {
    return path.posix.join(norm.slice(0, hbIdx), "curionila-data");
  }
  if (fs.existsSync(path.join(projectRoot, "server", "package.json"))) {
    return path.join(projectRoot, "server", "data");
  }
  return path.join(projectRoot, "data");
}

export const PROJECT_ROOT = resolveProjectRoot();
export const CONFIG_DIR = path.join(PROJECT_ROOT, "config");

export const DestinationSchema = z.object({
  integration_id: z.string().nullable().optional(),
  hub: z.string().optional(),
  token_key: z.string().optional(),
  handle: z.string().optional(),
  page_id: z.string().optional(),
  ig_user_id: z.string().optional(),
  threads_user_id: z.string().optional(),
  mode: z.string().default("native_mp4"),
  short_only: z.boolean().default(false),
  verified: z.boolean().default(false),
});

export function resolveDestinationAccountKey(
  slug: string,
  platform: string,
  dest: { hub?: string; token_key?: string }
): string {
  if (dest.token_key) return dest.token_key;
  if (dest.hub) return `hub:${dest.hub}`;
  return `${slug}:${platform}`;
}

export const ChannelConfigSchema = z.object({
  slug: z.string(),
  status: z.string().default("active"),
  priority: z.string().default("medium"),
  brand_name: z.string(),
  youtube_handle: z.string(),
  youtube_channel_id: z.string().default(""),
  legacy_postiz_id: z.string().default(""),
  audience_region: z.string().default(""),
  language: z.string(),
  languages_supported: z.array(z.string()).default([]),
  font_script: z.string().default("latin"),
  default_format: z.enum(["short", "long"]).default("short"),
  aspect_ratio: z.string().default("1080x1920"),
  target_duration_s: z.array(z.number()).default([25, 60]),
  longform_target_duration_s: z.array(z.number()).default([240, 480]),
  short_slots_utc: z.array(z.string()).default([]),
  language_slots_utc: z.record(z.array(z.string())).default({}),
  longform_slots_utc: z.array(z.string()).default([]),
  longform_days_utc: z.array(z.string()).default([]),
  avoid_utc_hours: z.array(z.number()).default([]),
  language_avoid_utc_hours: z.record(z.array(z.number())).default({}),
  min_gap_hours: z.number().default(2),
  max_per_day: z.number().default(1),
  phone_verified: z.boolean().default(false),
  use_hook_intro_cover: z.boolean().default(true),
  pin_first_comment: z.boolean().default(true),
  approval_mode: z.enum(["ramp", "manual", "auto"]).default("ramp"),
  human_verify_first_n: z.number().int().min(0).default(3),
  allow_photoreal_ai: z.boolean().default(false),
  default_playlist: z.string().nullable().optional(),
  companion_short_bridge: z
    .object({
      enabled: z.boolean(),
      delay_hours_after_longform: z.number().default(14),
      aspect_ratio: z.string().default("1080x1920"),
      target_duration_s: z.array(z.number()).default([28, 45]),
    })
    .optional(),
  voices: z.record(z.string()).default({}),
  style_archetype: z.string().default("cinematic-painterly"),
  typography: z.string().default("cinematic_serif_sans"),
  color_lut: z.string().default("payoff_gold"),
  music_mood: z.string().default("curiosity_pulse"),
  hook_preset: z.string().default("instant_action_punch"),
  destinations: z.record(DestinationSchema).default({}),
});

export const ChannelsFileSchema = z.object({
  schema_version: z.number(),
  updated_at: z.string(),
  owner_google_account: z.string(),
  shared_hubs: z.record(z.any()),
  channels: z.record(ChannelConfigSchema),
});

export type ChannelConfig = z.infer<typeof ChannelConfigSchema>;
export type ChannelsFile = z.infer<typeof ChannelsFileSchema>;

export interface AppConfigs {
  channelsFile: ChannelsFile;
  policy: any;
  experiments: any;
  playbook: any;
}

export function loadConfigs(configDir = CONFIG_DIR): AppConfigs {
  const channelsRaw = JSON.parse(fs.readFileSync(path.join(configDir, "channels.json"), "utf8"));
  const channelsFile = ChannelsFileSchema.parse(channelsRaw);
  const policy = JSON.parse(fs.readFileSync(path.join(configDir, "policy.json"), "utf8"));
  const experiments = JSON.parse(fs.readFileSync(path.join(configDir, "experiments.json"), "utf8"));
  const playbook = JSON.parse(fs.readFileSync(path.join(configDir, "playbook-sprint.json"), "utf8"));
  return { channelsFile, policy, experiments, playbook };
}

export interface EnvConfig {
  port: number;
  host: string;
  dbPath: string;
  mediaDir: string;
  dryRun: boolean;
  enableInternalCron: boolean;
  studioApiSecret: string;
  tokenEncryptionKey: string;
  alertWebhookUrl: string;
  publicBaseUrl: string;
  r2EndpointUrl: string;
  r2BucketName: string;
  r2PublicBaseUrl: string;
  r2LegacyPublicBaseUrls: string[];
  r2AccessKeyId: string;
  r2SecretAccessKey: string;
  r2CleanupMode: "preview" | "delete";
  r2CleanupRetentionDays: number;
  r2FreeLimitBytes: number;
  r2WarnStorageBytes: number;
  r2HardCapStorageBytes: number;
}

export function getEnvConfig(): EnvConfig {
  const defaultDataDir = resolveDefaultDataDir(PROJECT_ROOT);
  const parsedRetention = Number(process.env.R2_CLEANUP_RETENTION_DAYS || 7);
  const parsedHardCap = Number(process.env.R2_HARD_STORAGE_LIMIT_BYTES || 8_500_000_000);
  const hardCapBytes = Number.isFinite(parsedHardCap)
    ? Math.min(Math.max(1_000_000_000, parsedHardCap), 9_000_000_000)
    : 8_500_000_000;
  const parsedWarnCap = Number(process.env.R2_WARN_STORAGE_LIMIT_BYTES || 7_000_000_000);
  const warnBytes = Number.isFinite(parsedWarnCap)
    ? Math.min(Math.max(1_000_000_000, parsedWarnCap), hardCapBytes)
    : Math.min(7_000_000_000, hardCapBytes);

  return {
    port: Number(process.env.PORT || 4007),
    host: process.env.HOST || "0.0.0.0",
    dbPath: process.env.DB_PATH || path.join(defaultDataDir, "curionila.sqlite"),
    mediaDir: process.env.SERVER_MEDIA_DIR || path.join(defaultDataDir, "media"),
    dryRun: process.env.DRY_RUN !== "false",
    enableInternalCron: process.env.ENABLE_INTERNAL_CRON !== "false",
    studioApiSecret: process.env.STUDIO_API_SECRET || "",
    tokenEncryptionKey: process.env.TOKEN_ENCRYPTION_KEY || "",
    alertWebhookUrl: process.env.ALERT_WEBHOOK_URL || "",
    publicBaseUrl: process.env.PUBLIC_BASE_URL || "http://localhost:4007",
    r2EndpointUrl: (process.env.R2_ENDPOINT_URL || "").trim(),
    r2BucketName: (process.env.R2_BUCKET_NAME || "curionila-media").trim(),
    r2PublicBaseUrl: (process.env.R2_PUBLIC_BASE_URL || "").trim().replace(/\/+$/, ""),
    r2LegacyPublicBaseUrls: (process.env.R2_LEGACY_PUBLIC_BASE_URLS || "")
      .split(",")
      .map((s) => s.trim().replace(/\/+$/, ""))
      .filter(Boolean),
    r2AccessKeyId: (process.env.R2_ACCESS_KEY_ID || "").trim(),
    r2SecretAccessKey: (process.env.R2_SECRET_ACCESS_KEY || "").trim(),
    r2CleanupMode: process.env.R2_CLEANUP_MODE === "delete" ? "delete" : "preview",
    r2CleanupRetentionDays: Number.isFinite(parsedRetention) && parsedRetention >= 7 ? parsedRetention : 7,
    r2FreeLimitBytes: 10_000_000_000,
    r2WarnStorageBytes: warnBytes,
    r2HardCapStorageBytes: hardCapBytes,
  };
}
