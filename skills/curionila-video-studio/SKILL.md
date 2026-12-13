---
name: curionila-video-studio
description: Zero-paid-API remote video production and QA pipeline for CurioNila 9:16 Shorts and 16:9 Long-Form episodes using Antigravity generate_image, edge-tts, OpenCV camera/LUT/parallax, PyCairo motion graphics, SciPy procedural SFX + sidechain ducking (-14 LUFS), HarfBuzz multi-script captions, and automated QA gates.
---
# CurioNila Video Studio Skill

Produce cinema-grade **9:16 Shorts** (`1080x1920`) and **16:9 Long-Form** (`1920x1080`) with **zero paid AI APIs** via `/home/antigravity/curionila-studio/studio/curionila_engine/`.

## Mandatory Production & QA Rules
1. **Top-Sky Hook Continuity (0–1.0s):** Overlay opening hook text in the channel's caption font (`generate_hook_title_rgba`) inside the **upper sky (`y=185..430px`)** fading out cleanly over live Scene 1 (`render_video_job` applies `hook_overlay_rgba` inline in a single H.264 pass). Never cover the subject with a mismatched flat intro card.
2. **Continuous Progress Bar:** Use `"progress_bar": "full"` (`y=166` in `9:16`, drawn in-place) or `"none"` (`briefframe-docs`, `deepmesh-stories`). Never drop a progress bar mid-video.
3. **Aggressive Pacing:** Beat punch-ins/tilts every **2–3s** (explicit `beats` or theme `auto_beat_interval_s`), crisp `"hard_cut"` / `"zoom_punch_cut"` transitions, tight `pad_s = 0.16s` on Shorts.
4. **Tight Looping CTA (~2–2.5s):** End with `payoff -> fast answerable question -> 2–2.5s CTA -> loop to art "01"`. Never ask `"Did it work?"` for lab tests viewers cannot perform.
5. **Keyword-Only Captions Off Subject:** Keep `CAPTION_STOPWORDS` excluded from accent highlights (spoken non-keywords stay white). Place 9:16 captions at `center_y ≈ 0.722` (`< 1500px`), framing subjects higher (`cy ≈ 0.52–0.55`).
6. **Zero Visual Clutter & Large Callouts:** Keep `disclosure_label: ""` on stylized frames (cite in YT description). Keep units on count-ups (`"200 ms"`), render hero numbers `>= 146px` at top sky, avoid tiny tables.
7. **Scientific Precision Before TTS:** Verify claims/anatomy against `>= 2` primary sources (`"at the back of your brain"`, `"feels ticklish again"`) before TTS. `.meta.json` auto-invalidates cache on text/voice edits.
8. **Audio Ducking & Breath Gaps:** Mix music `3–5 dB` lower (`volume=0.52`, `12:1` sidechain), carve `0.3–0.45s` `music_drops` before reveals/CTA, add `reveal_hit` / `cut_tick` SFX, hit `-14 LUFS` / `<= -0.5 dBTP`, and export `master-audio-preview.mp3` when presenting for review.
9. **Automatic Per-Channel Themes (`channel_themes.py`):** Each channel's `style_archetype` automatically sets its caption panel style (`glass_pill`, `comic_outline`, `noir_bar`, `editorial_minimal`, `tech_frame`, `warm_storybook`), atmosphere, beat cadence, transition default, and 8 procedural music moods (surfaced in `next-brief` & `render-report.json`).

## Ultra-Low-Token Batch SOP (3–5 Videos in ~6 Turns)
Run routine batch episodes on the `flash` model tier (reserve `pro` for engine code/architecture):
1. **Multi-Channel Brief (1 command):**
   ```bash
   PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli next-brief <slug1> <slug2> <slug3>
   ```
2. **Batched Research (1 turn):** Verify trends + `>= 2` primary sources per topic in one multi-query search.
3. **Art Generation (parallel, 4/Short):** Call `generate_image` (`9:16` or `16:9`) leaving top sky (`y < 460`) and lower cushion (`y > 1320`) open. **Strictly NO text/letters/logos/real faces/photoreal AI.** **NEVER re-open generated images via `view_file`** — pass paths straight into `art_files`.
4. **Compact Batch Spec + One-Shot Produce (1 JSON ~700B/video -> 1 command):**
   Write `batch.json` (`jobs: [{job_id, channel, title, hook, cta_question, sources, art_files, scenes:[{text, img, callout?}]}]`) and run:
   ```bash
   PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli produce-batch outputs/batch.json --out-root outputs
   ```
   (Single video: `cli produce <job_dir> --hook "L1|L2" --art-files ...`; Long-form: add `chapter_title` + run `bridge-longform`.)
5. **Single Combined Visual QA + Batch Submit (1 view + 1 command):**
   Inspect ONLY `outputs/batch-qa-sheet.jpg` in **1 `view_file` call**, then submit all QA-passed jobs together:
   ```bash
   PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli submit-batch outputs/batch.json --out-root outputs --server https://studio.vantalume.com
   ```

## Zero-Art Multi-Language Dubbing SOP (YouTube 2026 Compliant)
Reuse clean `art/` plates & callouts across **different-language channels** (`en`, `es`, `pt-BR`, `hi`, `ml`) with **zero new `generate_image` calls**:
```bash
PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli dub-localize <source_job_dir> <locales.json> --out-root outputs
```
- **Policy Guardrails:** Blocked automatically if a target matches the source language or duplicates another target language; each channel receives its own native voice dub, localized HarfBuzz captions/cover/CTA, distinct `channel_themes.py` LUT/panel/music mood, and verified unique `video_sha256` (`forbid_identical_file_across_channels`).
- Reset chat after every **1–5 batch videos** to keep context lean.
