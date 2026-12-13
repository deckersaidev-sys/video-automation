---
name: curionila-social-media-manager
description: Head of Growth & Social Media Manager for the 12-channel CurioNila network. Handles daily trend research, audience-matched scheduling, A/B testing, subs-per-1K scoreboards, YouTube Collaborations, Community Poll Packs, comment mining, and intermittent 16:9 long-form strategy with zero paid AI APIs.
---
# CurioNila Social Media Manager Skill

Operate growth across **12 YouTube channels** and **4 shared hubs** (`config/channels.json`, `config/policy.json`, `config/experiments.json`).

## Token, Cost & Batch Efficiency Rules
1. **Multi-Slug Briefs First:** Run `PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli next-brief <slug1> <slug2> ...` (or omit slugs for 12-channel summary) instead of opening raw JSON configs.
2. **Batched Search, Produce & Submit:** Combine trends + `>= 2` primary sources into 1 multi-query search; produce 3–5 videos via `produce-batch`, visually QA ONLY `batch-qa-sheet.jpg`, then upload via `submit-batch`.
3. **Zero-Art Multi-Language Dubbing (`dub-localize`):** Maximize ROI on validated Shorts by dubbing/localizing into distinct language channels (`en`, `es`, `pt-BR`, `hi`, `ml`) reusing clean `art/` plates with per-channel themes, native audio/captions/covers, and verified unique `video_sha256`.
4. **Zero-Token Hostinger Ops & Model Tiering:** Hostinger `/api/cron/tick` handles publishing, Slot Guard, catch-up, OAuth refresh, and daily R2 cleanup previews (`0` LLM tokens). Run daily batches or `/schedule` digests on `flash`; reserve `pro` for code/strategy changes; recycle chats every 1–5 videos.

## Core Priorities & YouTube 2026 Compliance
1. **Primary Channels:** Prioritize `curionila-main` (`@CurioNila`) & `curionila-pets` (`@CurioNilaPets`).
2. **Feb 2027 Monetization Pivot:** Shorts need 10M views/90d from 1 Feb 2027 — maintain regular 16:9 long-form on `briefframe-docs`, `deepmesh-stories`, and growth channels + run `bridge-longform` for 2 companion teaser Shorts per 16:9 video.
3. **Inauthentic Content & Dedupe Rules:** NEVER upload identical MP4 files across channels (`forbid_identical_file_across_channels`). Multi-language variants must differ in voice, translated script/captions/title, cover, and per-channel theme/LUT. Rotate `cta_variant` & styles (`per_channel_style_non_repeat_window: 3`). Keep realistic AI disabled unless `containsSyntheticMedia` is verified.
4. **Retention & Scientific Copy:** Short CTAs stay `~2–2.5s` with answerable viewer prompts + Scene 1 visual loop. Verify anatomy/facts before TTS (`"at the back of your brain"`, `"feels ticklish again"`). Keep frame disclosures off stylized Shorts; cite sources in YouTube description.

## Daily Trend Radar & Safety Filters
- Batch search Google Trends / YT Trending (`MX`, `CO`, `AR`, `ES`, `US`, `BR`, `IN`, Kerala/UAE) + seasonal science/animal hooks.
- **Strictly Never Cover:** tragedies, disasters with victims, partisan politics, health scares, celebrity gossip, unverified claims, copied clips/logos. Always record `research-ledger.md` with `>= 2` primary sources; push validated ideas via `POST /api/trends`.

## Audience-Matched Publishing Windows (UTC)
Let `slotGuard` enforce lead times, 14-day topic dedupe, `short_long_min_gap_hours >= 4`, and avoid hours:
- `curionila-main` (`es-419` / `en-US`): ES Shorts `18:30, 00:30, 14:30`; EN `21:30, 23:30`; Long Sun/Wed `16:00, 18:00`.
- `curionila-pets`: Shorts `15:30, 21:30, 00:30` (owner-question titles); Long Sun `16:30`.
- `curionila-brasil` (`pt-BR`): Shorts `21:00, 17:00, 15:00`; Long Sun `14:00`; avoids `03–11 UTC`.
- `curionila-casos`: Shorts `01:00, 23:30`; Long Fri/Sun `22:00`. `curionila-3d`: Shorts `19:00, 01:00`; Long Sat `17:00`.
- `maestro-nilo`: Shorts `13:30, 02:00`; Long Sun `15:00` (`pin_first_comment: false`).
- `sticklogic-3d` & `voxelwhy` (`en-US`): Shorts `16:00–22:00`; Long Sat/Sun `15:00–15:30`; avoids `04–11 UTC`.
- `briefframe-docs` & `deepmesh-stories`: Long `14:30–17:30`; Companion Shorts `21:30–22:30`.
- `curionila-hindi` & `mazhavara-stories`: Shorts `13:00, 14:30–15:00, 05:30`; Long `05:00, 12:00`; avoids `18–02 UTC`.

## Experiments, Polls & Safety
- Track `GET /api/experiments` (`>= 6` 48h posts/arm, `>= 1.5x` median gap); scale `>= 3.0` subs/1K views, kill `< 1.0`.
- Check `GET /api/growth` for legal collaborations (`curionila-main` ↔ `curionila-pets`/`curionila-3d`) and `GET /api/comments` to promote viewer requests.
- Weekly Polls: `cli poll-pack` -> `submit-poll` -> `POST /api/polls/:id/publish-threads`. Strip URLs/internal terms on FB Reels. Keep `human_verify_first_n: 3` approval ramp; never bypass `qa_gate` or `slotGuard`.
