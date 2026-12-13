---
name: curionila-video-studio
description: Zero-paid-API remote video production and QA pipeline for CurioNila 9:16 Shorts and 16:9 Long-Form episodes using Antigravity generate_image, edge-tts, OpenCV camera/LUT/parallax, PyCairo motion graphics, SciPy procedural SFX + sidechain ducking (-14 LUFS), HarfBuzz multi-script captions, and automated QA gates.
---

# CurioNila Video Studio Skill

Produce cinema-grade **9:16 Shorts** (`1080x1920`) and **16:9 Long-Form** (`1920x1080`) videos remotely with **zero paid AI APIs**, using `/home/antigravity/curionila-studio/studio/curionila_engine/`.

## Low-Token Production SOP (One Job = One Folder `outputs/<job_id>/`)

Follow this streamlined sequence to minimize AI context & image token overhead (~70–85% fewer tokens per video):

1. **Compact Brief First (Never Dump Raw Config Files):**
   - Run one command instead of reading full `channels.json`, `policy.json`, `playbook-sprint.json`, and `experiments.json`:
     ```bash
     PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli next-brief <channel_slug>
     ```
2. **Research & Tight Script:**
   - Verify facts with >= 2 primary sources in 1 batched multi-query search and log `<job_dir>/research-ledger.md`.
   - Use **4–5 hero scenes** per 30–45s Short (re-using/re-framing camera crops or `callout` animations instead of generating 6–8 separate images when natural).
   - Craft a hook that lands at `t=0.0s` (no slow fade-in, no title card intro, no `"Illustration. Not to scale."` banner in the first `2.2s`).
   - Choose `hook_preset`: `instant_action_punch`, `question_banner` (default for Pets `PETS-H1` arm B), `split_ab_tease`, or `mystery_meter`.
   - End Shorts with: `payoff -> 1-3 word debate question -> rotated subscribe_cta` (never repeat the same CTA line consecutively).
   - For 16:9 Long-Form episodes, structure beats into named chapters (`chapter_title` on scene boundaries) with visual resets every 8–12 seconds.
3. **Original Visual Art (Zero Paid APIs):**
   - Generate original stylized illustrations using `generate_image` (`AspectRatio: "9:16"` for Shorts, `"16:9"` for Long-Form).
   - **Strict Art Rules:** NO embedded text, NO letters/numbers, NO logos, NO identifiable real faces, NO photorealistic scenes unless synthetic-media disclosure flags are verified.
   - **Zero Duplicate Image Reads:** Because `generate_image` already returns each image visually in its tool output, **do NOT re-open generated images with `view_file`** unless regenerating a flawed frame. Pass their file paths straight into `--art-files` below.
4. **Write `job.json` & `publishing/captions.json`:**
   - Include `job_id`, `channel_slug`, `format` (`"short"` or `"long"`), `language`, `title` (NO `|` or `#N`!), `hook_banner`, `hook_preset`, `out_filename`, `keywords`, `sources`, `style_family`, `cta_variant`, and `scenes[]`.
   - Ensure `facebook_caption` in `publishing/captions.json` has zero URLs and zero internal notes.
5. **One-Shot Produce (Ingest Art + Render + Clean Cover + Hook Bake + QA Gate):**
   ```bash
   PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli produce <job_dir> \
     --hook "LINE 1|LINE 2" \
     --art-files <generated_img_1> <generated_img_2> ...
   ```
   - Automatically converts `--art-files` into `art/01.png`, `02.png`, ...; renders H.264 + AAC (`-14 LUFS`, `-1.8 dBTP` headroom); builds clean covers from `art/` without burned-in captions; bakes `0.7s` hook intro when `channel.use_hook_intro_cover` is `true` (fast x264 preset); auto-lints `publishing/captions.json -> facebook_caption`; generates `qa-master-sheet.jpg`; and prints a single ultra-compact JSON scorecard.
6. **Single-Image Visual QA Check (`1` `view_file` call):**
   - Visually inspect ONLY `<job_dir>/qa-master-sheet.jpg` (`1` `view_file` call covering Cover/Thumb, Safe-Zone, Scene Progression, Caption Legibility, and Indic Shaping when applicable).
   - Only open individual sheets (`timing-review.jpg`, etc.) if `qa-master-sheet.jpg` reveals an anomaly.
7. **Submit to Studio Server (Verify-First-N Ramp -> Auto-Schedule):**
   ```bash
   PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli submit <job_dir> --server https://studio.vantalume.com
   ```
   - First `human_verify_first_n` (default 3) uploads per channel pause in `pending_review` for owner approval; subsequent QA-passed jobs auto-schedule into legal audience-matched slots.
8. **If Long-Form (`format: "long"`), Spawn Companion Teaser Shorts:**
   ```bash
   PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli bridge-longform <job_dir> outputs/
   ```
9. **Batch Sizing Rule:** Start a fresh chat after every **1–3 videos** so accumulated images and logs do not bloat prompt context on subsequent turns.
