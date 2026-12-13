---
name: curionila-video-studio
description: Zero-paid-API remote video production and QA pipeline for CurioNila 9:16 Shorts and 16:9 Long-Form episodes using Antigravity generate_image, edge-tts, OpenCV camera/LUT/parallax, PyCairo motion graphics, SciPy procedural SFX + sidechain ducking (-14 LUFS), HarfBuzz multi-script captions, and automated QA gates.
---
# CurioNila Video Studio Skill

Produce cinema-grade **9:16 Shorts** (`1080x1920`) and **16:9 Long-Form** (`1920x1080`) videos remotely with **zero paid AI APIs**, using `/home/antigravity/curionila-studio/studio/curionila_engine/`.

## Production & QA Rules (Learned from Episode 1 Review)

Always apply these mandatory rules across scripts, visual design, audio mixing, and QA:

1. **Hook (0–1.0s) Continuity & Framing:** Render the opening title over the live moving Scene 1 in the channel's **caption font** (`preset=ch.typography`, `generate_hook_title_rgba`), placed cleanly in the **upper sky zone (`y=185..430px`)** with a smooth alpha fade-out — NEVER slap an opaque mismatched-serif cover card over the subject or jump to a different background at `0.7s`.
2. **Continuous Progress Bar:** Show a slim continuous `0% -> 100%` progress bar (`"progress_bar": "full"`, `y=166` in `9:16`) across the entire Short, or omit it completely (`"none"`). Never render a 2–3s progress bar that disappears mid-video.
3. **Aggressive Shorts Pacing:** Deliver a visual beat change every **2–3 seconds** via explicit `beats` (`ShotBeat` punch-ins / zooms / micro-tilts keyed to keywords) or auto beat generation, and cut with `"hard_cut"` / crisp `"zoom_punch_cut"` rather than slow crossfade drifts. Keep Short scene audio padding tight (`pad_s = 0.16s`).
4. **Tight Looping Ending CTA (~2–2.5s):** Keep the closing CTA to **~2–2.5 seconds** (under 7% of a Short, never 6–7s / 15%), ask a fast answerable viewer question (never ask `"Did it work?"` for a lab/robot test viewers can't perform), and end visually on `image_key` `"01"` with camera pull-back matching Frame 0 for a seamless loop.
5. **Keyword-Only Captions Off the Subject:** Enforce `CAPTION_STOPWORDS` so filler/function words (`THE`, `AND`, `FOR`, `MORE`, `YOUR`, etc.) NEVER receive accent highlighting (highlight only true content keywords; active spoken non-keywords stay crisp white). Place 9:16 captions cleanly below the subject (`center_y ≈ 0.722`, `y ≈ 1326..1448px`, strictly `< 1500px`) and frame subjects slightly higher (`cy ≈ 0.52–0.55`).
6. **Zero Clutter & Phone-Legible Data Callouts:** Default `disclosure_label` to `""` on stylized 3D/voxel/illustrated Shorts (keep synthetic/illustration disclosures in the YouTube description instead of burning `"Illustration. Not to scale."` onto every frame). Preserve unit suffixes during count-up (`"200 ms"`), render hero callouts huge (`>= 146px` vertical) above the subject, and omit cramped sub-tables unless comparison labels are `>= 48–50px`.
7. **Scientific & Anatomical Precision Before TTS:** Fact-check phrasing against primary sources before rendering voice tracks (e.g., cerebellum sits `"at the back of your brain"`, NOT `"behind your brain"`; avoid overclaiming `"suddenly tickles"` when `"feels ticklish again"` is scientifically accurate). Remember `generate_scene_audio` tracks `.meta.json` (`voice` + `text`) so script edits automatically regenerate fresh Edge-TTS audio.
8. **Deeper Music Ducking, Breath Gaps & Auditioning:** Mix background music at least `3–5 dB` lower under voice (`volume=0.52` + `12:1` sidechain ducking), carve `0.3–0.45s` `music_drops` breath gaps right before key reveals and the closing CTA, trigger distinct `reveal_hit` SFX on hero callouts (`"200 ms"`) and `cut_tick` on punch-ins, target `-14 LUFS` / `<= -0.5 dBTP`, and export `master-audio-preview.mp3` alongside visual QA sheets so voice quality, ducking, and SFX can be auditioned directly.
9. **Per-Channel Visual & Audio Themes (`channel_themes.py`):** Per-channel themes apply automatically from each channel's `style_archetype` across all 12 channels — selecting among 6 caption panel styles (`glass_pill`, `comic_outline`, `noir_bar`, `editorial_minimal`, `tech_frame`, `warm_storybook`), rays/particles/grain/vignette atmosphere, beat pacing intervals & tilts, default scene transitions, progress bar defaults, and 8 procedural music moods — and are surfaced in `next-brief` (`caption_style`, `beat_interval_s`, `art_direction`) and `render-report.json` (`theme`).

## Low-Token Production SOP (One Job = One Folder `outputs/<job_id>/`)

Follow this streamlined sequence to minimize AI context & image token overhead (~70–85% fewer tokens per video):

1. **Compact Brief First (Never Dump Raw Config Files):**
   - Run one command instead of reading full `channels.json`, `policy.json`, `playbook-sprint.json`, and `experiments.json`:
     ```bash
     PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli next-brief <channel_slug>
     ```
2. **Research & Tight Script:**
   - Verify facts with >= 2 primary sources in 1 batched multi-query search, verify anatomical/scientific wording, and log `<job_dir>/research-ledger.md`.
   - Use **4–5 hero scenes** per 30–45s Short (re-using/re-framing camera crops, `ShotBeat` punch-ins every 2–3s, or `callout` animations; loop back to `"01"` on the `~2–2.5s` closing CTA).
   - Craft a hook that lands at `t=0.0s` (no slow fade-in, no opaque flat intro card covering the subject, no burned-in `"Illustration. Not to scale."` label).
   - Set `"progress_bar": "full"` (`"none"` when unwanted) and choose `hook_preset`: `instant_action_punch`, `question_banner` (default for Pets `PETS-H1` arm B), `split_ab_tease`, or `mystery_meter` (text-only upper-sky hook + full-video bar).
   - End Shorts with: `payoff -> crisp 2–2.5s answerable question CTA -> visual loop to opening frame` (never repeat the same CTA line consecutively).
   - For 16:9 Long-Form episodes, structure beats into named chapters (`chapter_title` on scene boundaries) with visual resets every 8–12 seconds.
3. **Original Visual Art (Zero Paid APIs):**
   - Generate original stylized illustrations using `generate_image` (`AspectRatio: "9:16"` for Shorts, `"16:9"` for Long-Form), keeping clean sky headroom at top (`y < 460`) and clean lower cushion (`y > 1320`) for captions in 9:16.
   - **Strict Art Rules:** NO embedded text, NO letters/numbers, NO logos, NO identifiable real faces, NO photorealistic scenes unless synthetic-media disclosure flags are verified.
   - **Zero Duplicate Image Reads:** Because `generate_image` already returns each image visually in its tool output, **do NOT re-open generated images with `view_file`** unless regenerating a flawed frame. Pass their file paths straight into `--art-files` below.
4. **Write `job.json` & `publishing/captions.json`:**
   - Include `job_id`, `channel_slug`, `format` (`"short"` or `"long"`), `language`, `title` (NO `|` or `#N`!), `hook_banner`, `hook_preset`, `"progress_bar": "full"`, `"disclosure_label": ""`, `out_filename`, curated content `keywords` (excluding stopwords), `sources`, `style_family`, `cta_variant`, and `scenes[]` (with `transition: "hard_cut"` / `"zoom_punch_cut"` and `beats[]` every 2–3s).
   - Ensure `facebook_caption` in `publishing/captions.json` has zero URLs and zero internal notes.
5. **One-Shot Produce (Ingest Art + Render + Top-Sky Hook Overlay + QA Gate):**
   ```bash
   PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli produce <job_dir> \
     --hook "LINE 1|LINE 2" \
     --art-files <generated_img_1> <generated_img_2> ...
   ```
   - Automatically converts `--art-files` into `art/01.png`, `02.png`, ...; renders H.264 + AAC (`-14 LUFS`, `-1.8 dBTP` headroom, deeper voice ducking, breath drops, `reveal_hit` SFX); builds clean covers from `art/` without burned-in captions; bakes the transparent matching-font upper-sky hook title (`hook-title-*.png` fading cleanly over live Scene 1) when `channel.use_hook_intro_cover` is `true`; auto-lints `publishing/captions.json -> facebook_caption`; generates `qa-master-sheet.jpg`; and prints a single ultra-compact JSON scorecard.
6. **Single-Image Visual QA & Audio Preview (`1` `view_file` call + audio extract):**
   - Visually inspect ONLY `<job_dir>/qa-master-sheet.jpg` (`1` `view_file` call covering Cover/Thumb, Safe-Zone, Scene Progression, Caption Legibility, and Indic Shaping when applicable). Also verify captions sit below the subject without covering hands/faces, only content keywords are accented, and the hook title stays in the top sky.
   - Export a lightweight MP3 (`master-audio-preview.mp3`) alongside QA artifacts when presenting for owner review so voice cadence, ducking, and reveal SFX can be auditioned separately.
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
