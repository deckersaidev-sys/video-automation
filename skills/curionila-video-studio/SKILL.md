---
name: curionila-video-studio
description: Zero-paid-API remote video production and QA pipeline for CurioNila 9:16 Shorts and 16:9 Long-Form episodes using Antigravity generate_image, edge-tts, OpenCV camera/LUT/parallax, PyCairo motion graphics, SciPy procedural SFX + sidechain ducking (-14 LUFS), HarfBuzz multi-script captions, and automated QA gates.
---

# CurioNila Video Studio Skill

Produce cinema-grade **9:16 Shorts** (`1080x1920`) and **16:9 Long-Form** (`1920x1080`) videos remotely with **zero paid AI APIs**, using `/home/antigravity/curionila-studio/studio/curionila_engine/`.

## Production Workflow (One Job = One Folder `outputs/<job_id>/`)

1. **Research & Script:**
   - Verify facts with >= 2 primary sources (`research-ledger.md`).
   - Craft a hook that lands at `t=0.0s` (no slow fade-in, no title card intro, no `"Illustration. Not to scale."` banner in the first `2.2s`).
   - Choose `hook_preset`: `instant_action_punch`, `question_banner` (default for Pets `PETS-H1` arm B), `split_ab_tease`, or `mystery_meter`.
   - End Shorts with: `payoff -> 1-3 word debate question -> rotated subscribe_cta` (never repeat the same CTA line consecutively).
   - For 16:9 Long-Form episodes, structure beats into named chapters (`chapter_title` on scene boundaries) with visual resets every 8–12 seconds.
2. **Original Visual Art (Zero Paid APIs):**
   - Generate original stylized illustrations using Antigravity's built-in `generate_image` tool (`AspectRatio: "9:16"` for Shorts, `"16:9"` for Long-Form) and save into `<job_dir>/art/01.png`, `02.png`, etc.
   - **Strict Art Rules:** NO embedded text, NO letters/numbers, NO logos, NO identifiable real faces, NO photorealistic scenes unless synthetic-media disclosure flags are verified.
   - Inspect each generated PNG before rendering to confirm clean framing and bright readable visuals.
3. **Write `job.json`:**
   - Include `job_id`, `channel_slug`, `format` (`"short"` or `"long"`), `language`, `title` (NO `|` or `#N`!), `hook_banner`, `hook_preset`, `out_filename`, `keywords`, `sources`, `style_family`, `cta_variant`, and `scenes[]` (with `narration`, `image_key`, `heading`, `chapter_title`, `transition`: `crossfade|whip_pan|light_leak|zoom_punch_cut`, `lut`, `parallax`, optional `callout` with rolling `number` and `compare` bars).
4. **Render Video + Covers:**
   ```bash
   PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli render <job_dir>
   PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli cover <job_dir> --hook "LINE 1|LINE 2" --bake-hook-secs 0.7
   ```
   - Omit `--bake-hook-secs 0.7` when `channel.use_hook_intro_cover` is `false` (e.g., `curionila-main`, which uses phone-verified custom thumbnails).
   - For `format: "long"`, `cover` automatically generates dual A/B thumbnails (`thumb-A.png` + `thumb-B.png`) + `thumb-ab-check.jpg`.
5. **Automated Technical & Policy QA Gate:**
   ```bash
   PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli qa <job_dir>
   ```
   - Must pass: `1080x1920` or `1920x1080` H.264/AAC 48kHz stereo, clean decode, `-14 LUFS` (`[-16.5, -12.5]`), peak `< -0.5 dBTP`, `>= 3` pauses on `voice_bus.wav`, exact SRT script match, `frame0_mean_luma >= 28`, and policy lint.
6. **Mandatory Visual Inspection (`view_file`):**
   - Inspect `scene-review.jpg`, `caption-review.jpg`, `timing-review.jpg`, `safezone-check.jpg`, `publishing/thumb-check.jpg` (or `thumb-ab-check.jpg`), and `indic-shaping-check.jpg` (for `hi`/`ml`).
   - Reject and re-render if any caption clips out of the green safe-zone box, any Indic conjunct is broken, or any visual crops awkwardly.
7. **Submit to Studio Server (Verify-First-N Ramp -> Auto-Schedule):**
   ```bash
   PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli submit <job_dir> --server http://127.0.0.1:4007
   ```
   - First `human_verify_first_n` (default 3) uploads per channel pause in `pending_review` for owner approval in the web dashboard; subsequent QA-passed jobs auto-schedule into legal audience-matched slots.
8. **If Long-Form (`format: "long"`), Spawn Companion Teaser Shorts:**
   ```bash
   PYTHONPATH=/home/antigravity/curionila-studio/studio python3 -m curionila_engine.cli bridge-longform <job_dir> outputs/
   ```
