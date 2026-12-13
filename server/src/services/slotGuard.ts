import { AppConfigs, ChannelConfig } from "../config.js";
import { AppDb } from "../db/database.js";

const STOPWORDS = new Set([
  "el", "la", "los", "las", "un", "una", "unos", "unas", "de", "del", "y", "o", "que",
  "por", "porque", "como", "es", "son", "se", "su", "sus", "en", "a", "al", "con", "para",
  "lo", "le", "les", "tiene", "tienen", "puede", "pueden", "este", "esta", "mas", "muy", "no", "si", "ya",
  "o", "a", "os", "as", "um", "uma", "do", "da", "dos", "das", "e", "ou", "em", "no", "na", "ao", "com", "tem",
  "the", "an", "of", "and", "or", "that", "why", "what", "how", "is", "are", "it", "its", "in", "on", "at",
  "to", "with", "for", "this", "these", "those", "can", "does", "do", "has", "have", "more", "very", "not", "your", "you",
]);

function stripAccents(s: string): string {
  return s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
}

export function titleTokens(title: string): Set<string> {
  const words = stripAccents(title).match(/[a-z0-9]+/g) || [];
  const out = new Set<string>();
  for (let w of words) {
    if (STOPWORDS.has(w)) continue;
    if (w.length <= 2 && !/^\d{2,}$/.test(w)) continue;
    if (w.length > 4 && w.endsWith("s")) w = w.slice(0, -1);
    out.add(w);
  }
  return out;
}

export function titleSimilarity(a: string, b: string): number {
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const union = new Set([...ta, ...tb]).size;
  return union === 0 ? 0 : inter / union;
}

export function distinctiveWords(title: string): Set<string> {
  const out = new Set<string>();
  for (const w of titleTokens(title)) if (w.length >= 6) out.add(w);
  for (const num of title.match(/\d+/g) || []) out.add(num);
  return out;
}

export function guessLanguage(title: string): string {
  if (/[\u0900-\u097F]/.test(title)) return "hi";
  if (/[\u0D00-\u0D7F]/.test(title)) return "ml";
  if (/[ãõç]|\snão\s/i.test(title)) return "pt";
  if (/[¿¡ñ]/i.test(title)) return "es";
  const words = title.toLowerCase().match(/[a-zà-ÿ]+/g) || [];
  let es = 0, en = 0, pt = 0;
  for (const w of words) {
    if (["que", "como", "por", "para", "con", "tu", "gato", "perro", "porqué"].includes(w)) es++;
    if (["the", "why", "how", "what", "your", "can", "you"].includes(w)) en++;
    if (["como", "por", "seu", "sua", "mais", "não"].includes(w)) pt++;
  }
  if (en >= es && en >= pt) return "en";
  if (pt > es) return "pt";
  return "es";
}

export interface SlotCheckInput {
  channelSlug: string;
  title: string;
  language: string;
  format: "short" | "long";
  publishAt: Date;
  isBreakingTrend?: boolean;
  styleFamily?: string;
  ctaVariant?: string;
  ignoreJobId?: number;
  now?: Date;
  skipLeadTimeCheck?: boolean;
}

export interface SlotCheckResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export function validateSlot(db: AppDb, configs: AppConfigs, input: SlotCheckInput): SlotCheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const ch: ChannelConfig | undefined = configs.channelsFile.channels[input.channelSlug];
  if (!ch) {
    return { ok: false, errors: [`Unknown channel: ${input.channelSlug}`], warnings };
  }

  const pol = configs.policy;
  const badTitleRe = new RegExp(pol.title_rules.forbidden_regex);
  if (input.title.length > pol.title_rules.max_length) {
    errors.push(`Title length ${input.title.length} exceeds ${pol.title_rules.max_length}`);
  }
  if (badTitleRe.test(input.title)) {
    errors.push("Title contains forbidden '|' or '#N' suffix (put series #N on cover & description only)");
  }

  const now = input.now || new Date();
  if (!input.skipLeadTimeCheck) {
    const minLeadHours = input.isBreakingTrend
      ? pol.scheduling.breaking_trend_lead_time_hours
      : pol.scheduling.normal_lead_time_hours;
    const diffHours = (input.publishAt.getTime() - now.getTime()) / 3600000;
    if (diffHours < minLeadHours - 0.01) {
      errors.push(`Lead time ${diffHours.toFixed(2)}h is below minimum ${minLeadHours}h`);
    }
  }

  const lang2 = (input.language || ch.language).split("-")[0].toLowerCase();
  const avoidHours = ch.language_avoid_utc_hours?.[lang2] ?? ch.avoid_utc_hours;
  const utcHour = input.publishAt.getUTCHours();
  if (avoidHours.includes(utcHour)) {
    errors.push(`Dead hour ${String(utcHour).padStart(2, "0")}:xx UTC is blocked for ${ch.brand_name} (${lang2})`);
  }

  const windowDays = Number(pol.scheduling.topic_dedupe_window_days || 14);
  const startWindow = new Date(input.publishAt.getTime() - windowDays * 86400000).toISOString();
  const endWindow = new Date(input.publishAt.getTime() + windowDays * 86400000).toISOString();

  const existing = db
    .prepare(
      `SELECT sp.id, sp.job_id, sp.channel_slug, sp.publish_at, sp.state, j.title, j.language, j.format, j.style_family, j.cta_variant
       FROM scheduled_posts sp
       JOIN jobs j ON j.id = sp.job_id
       WHERE sp.platform = 'youtube'
         AND sp.state IN ('queued', 'publishing', 'published')
         AND sp.publish_at BETWEEN ? AND ?`
    )
    .all(startWindow, endWindow) as Array<{
    id: number;
    job_id: number;
    channel_slug: string;
    publish_at: string;
    state: string;
    title: string;
    language: string;
    format: string;
    style_family: string;
    cta_variant: string;
  }>;

  const targetDateStr = input.publishAt.toISOString().slice(0, 10);
  let sameDayCount = 0;

  for (const row of existing) {
    if (input.ignoreJobId && row.job_id === input.ignoreJobId) continue;
    const rowAt = new Date(row.publish_at);
    const gapHours = Math.abs(rowAt.getTime() - input.publishAt.getTime()) / 3600000;

    if (row.channel_slug === input.channelSlug) {
      if (row.publish_at.slice(0, 10) === targetDateStr) {
        sameDayCount++;
      }
      if (gapHours < ch.min_gap_hours) {
        errors.push(`Slot within ${ch.min_gap_hours}h min gap of '${row.title}' at ${row.publish_at}`);
      }
      const slMinGap = Number(pol.scheduling.short_long_min_gap_hours || 4);
      if (row.format !== input.format && gapHours < slMinGap) {
        errors.push(`Short/Long-Form gap ${gapHours.toFixed(1)}h < ${slMinGap}h on ${ch.brand_name}`);
      }
    }

    const sim = titleSimilarity(input.title, row.title);
    const rowLang2 = (row.language || guessLanguage(row.title)).split("-")[0].toLowerCase();
    const threshold = Number(pol.scheduling.topic_similarity_threshold || 0.5);

    if (sim >= threshold && rowLang2 === lang2) {
      errors.push(`Topic clash (${sim.toFixed(2)}) with '${row.title}' on ${row.channel_slug}`);
    } else if (row.channel_slug === input.channelSlug && rowLang2 !== lang2) {
      const da = distinctiveWords(input.title);
      const dbWords = distinctiveWords(row.title);
      let sharedDist = 0;
      for (const w of da) if (dbWords.has(w)) sharedDist++;
      if (sharedDist >= 2 || (sharedDist === 1 && sim > 0)) {
        errors.push(`Translated duplicate on same channel within ${windowDays}d: '${row.title}'`);
      }
    }
  }

  if (sameDayCount >= ch.max_per_day) {
    errors.push(`Daily cap reached on ${ch.brand_name}: ${sameDayCount}/${ch.max_per_day} on ${targetDateStr}`);
  }

  // Per-channel 3-video variety guard
  const recentWindow = Number(pol.youtube_2026_rules?.per_channel_style_non_repeat_window || 3);
  const recentJobs = db
    .prepare(
      `SELECT style_family, cta_variant FROM jobs
       WHERE channel_slug = ? AND status NOT IN ('rejected')
       ORDER BY id DESC LIMIT ?`
    )
    .all(input.channelSlug, recentWindow) as Array<{ style_family: string; cta_variant: string }>;

  if (input.ctaVariant && recentJobs.some((r) => r.cta_variant && r.cta_variant === input.ctaVariant)) {
    warnings.push(`CTA variant '${input.ctaVariant}' repeated within last ${recentWindow} videos`);
  }
  if (input.styleFamily && recentJobs.length >= 2 && recentJobs.every((r) => r.style_family === input.styleFamily)) {
    warnings.push(`Visual style '${input.styleFamily}' used consecutively; consider varying style/palette`);
  }

  return { ok: errors.length === 0, errors, warnings };
}

export function findNextLegalSlot(
  db: AppDb,
  configs: AppConfigs,
  params: {
    channelSlug: string;
    title: string;
    language: string;
    format: "short" | "long";
    afterDate?: Date;
    isBreakingTrend?: boolean;
    ignoreJobId?: number;
  }
): Date {
  const ch = configs.channelsFile.channels[params.channelSlug];
  if (!ch) throw new Error(`Unknown channel ${params.channelSlug}`);

  const base = params.afterDate || new Date();
  const lang2 = (params.language || ch.language).split("-")[0].toLowerCase();

  const slots =
    params.format === "long"
      ? ch.longform_slots_utc.length > 0
        ? ch.longform_slots_utc
        : ["16:00"]
      : ch.language_slots_utc?.[lang2]?.length
      ? ch.language_slots_utc[lang2]
      : ch.short_slots_utc.length > 0
      ? ch.short_slots_utc
      : ["18:30"];

  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const preferredDays = params.format === "long" && ch.longform_days_utc.length > 0 ? new Set(ch.longform_days_utc) : null;

  // Two passes for long-form: preferred days first, then any legal day
  const dayPasses = preferredDays ? [true, false] : [false];

  for (const enforcePreferredDays of dayPasses) {
    for (let dayOffset = 0; dayOffset < 28; dayOffset++) {
      const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate() + dayOffset));
      if (enforcePreferredDays && preferredDays && !preferredDays.has(dayNames[d.getUTCDay()])) {
        continue;
      }
      for (const hhmm of slots) {
        const [hh, mm] = hhmm.split(":").map(Number);
        const cand = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hh, mm, 0));
        if (cand.getTime() <= base.getTime()) continue;
        const res = validateSlot(db, configs, {
          channelSlug: params.channelSlug,
          title: params.title,
          language: params.language,
          format: params.format,
          publishAt: cand,
          isBreakingTrend: params.isBreakingTrend,
          ignoreJobId: params.ignoreJobId,
          now: base,
        });
        if (res.ok) return cand;
      }
    }
  }

  throw new Error(`No legal slot found within 28 days for ${params.channelSlug}`);
}
