"""Compact job compiler and batched produce/submit workflow.

Reduces LLM context/output tokens per video by compiling ~700-byte compact job
specs into full ``job.json``, ``publishing/captions.json``, and
``research-ledger.md``, running single-pass hook+render+QA, and building one
combined ``batch-qa-sheet.jpg`` per batch.
"""

from __future__ import annotations

import asyncio
import json
import re
import shutil
from pathlib import Path
from typing import Any

from PIL import Image

from .channel_themes import get_channel_theme
from .config_loader import ChannelConfig, get_channel
from .covers import generate_hook_title_rgba, generate_longform_ab_thumbnails, generate_short_cover
from .publisher_client import submit_job_to_server
from .qa_gate import build_batch_qa_sheet, run_qa_gate
from .renderer import VideoJobSpec, _accent_for_channel, render_video_job
from .typography import CAPTION_STOPWORDS


def _accent_hex(ch: ChannelConfig) -> str:
    r, g, b = _accent_for_channel(ch)
    return f"#{r:02X}{g:02X}{b:02X}"


def extract_salient_keywords(
    texts: list[str],
    extra: list[str] | None = None,
    limit: int = 16,
) -> list[str]:
    """Extract non-stopword content keywords + digits cleanly from narration lines."""
    seen: set[str] = set()
    numeric: list[str] = []
    regular: list[str] = []

    def _consider(tok: str, priority: bool = False) -> None:
        cleaned = tok.strip(".,!?;:\"'()[]{}«»¡¿—–-।॥ \t\n")
        if not cleaned:
            return
        low = cleaned.lower()
        if low in CAPTION_STOPWORDS:
            return
        has_digit = any(c.isdigit() for c in cleaned)
        if not has_digit and len(cleaned) < 3:
            return
        if low in seen:
            return
        seen.add(low)
        if has_digit or priority:
            numeric.append(cleaned)
        else:
            regular.append(cleaned)

    for tok in extra or []:
        _consider(str(tok), priority=True)
    for line in texts:
        for tok in str(line).split():
            _consider(tok)

    return (numeric + regular)[:limit]


def compile_compact_job(
    raw: dict[str, Any],
    out_root: Path,
    config_dir: Path | None = None,
) -> tuple[Path, dict[str, Any]]:
    """Expand a compact video spec into full job.json, captions.json, art/, and research-ledger.md."""
    job_id = str(raw["job_id"]).strip()
    slug = str(raw.get("channel") or raw.get("channel_slug") or "").strip()
    if not slug:
        raise ValueError(f"Job '{job_id}' missing 'channel' or 'channel_slug'")

    ch = get_channel(slug, config_dir=config_dir)
    theme = get_channel_theme(ch)
    fmt = str(raw.get("format") or ch.default_format or "short")
    lang = str(raw.get("language") or ch.language or "en-US")
    title = re.sub(r"[|#]\s*\d*", "", str(raw["title"])).strip()
    hook_raw = str(raw.get("hook") or title).strip()
    hook_banner = str(raw.get("hook_banner") or hook_raw.replace("|", " ")).strip()
    cta_q = str(raw.get("cta_question") or raw.get("cta") or "What do you think? Comment below!").strip()
    if ch.pin_first_comment and "?" not in cta_q:
        cta_q = f"{cta_q.rstrip('.!')}?"

    sources = [str(s).strip() for s in (raw.get("sources") or []) if str(s).strip()]
    raw_scenes = list(raw.get("scenes") or [])
    if not raw_scenes:
        raise ValueError(f"Job '{job_id}' has no scenes")

    job_dir = out_root / job_id
    pub_dir = job_dir / "publishing"
    pub_dir.mkdir(parents=True, exist_ok=True)

    art_files = list(raw.get("art_files") or [])
    if art_files:
        art_dir = job_dir / "art"
        art_dir.mkdir(parents=True, exist_ok=True)
        for idx, src in enumerate(art_files, 1):
            with Image.open(Path(src)) as im:
                im.convert("RGB").save(art_dir / f"{idx:02d}.png")

    narrations: list[str] = []
    first_img_key = str(raw_scenes[0].get("img") or raw_scenes[0].get("image_key") or "01")
    compiled_scenes: list[dict[str, Any]] = []
    n_scenes = len(raw_scenes)

    for idx, sc in enumerate(raw_scenes):
        text = str(sc.get("text") or sc.get("narration") or "").strip()
        narrations.append(text)
        img_key = str(sc.get("img") or sc.get("image_key") or f"{idx + 1:02d}")
        is_loop_end = fmt != "long" and idx == n_scenes - 1 and n_scenes >= 3 and img_key == first_img_key

        if is_loop_end:
            z0, z1 = 1.12, 1.06
            c0, c1 = [0.5, 0.53], [0.5, 0.54]
        elif idx % 2 == 0:
            z0, z1 = 1.06, 1.14
            c0, c1 = [0.49, 0.54], [0.51, 0.51]
        else:
            z0, z1 = 1.07, 1.15
            c0, c1 = [0.51, 0.53], [0.49, 0.51]

        scene_obj: dict[str, Any] = {
            "narration": text,
            "image_key": img_key,
            "heading": str(sc.get("heading") or ""),
            "chapter_title": sc.get("chapter_title"),
            "transition": sc.get("transition") or theme.default_transition,
            "z0": float(sc.get("z0", z0)),
            "z1": float(sc.get("z1", z1)),
            "c0": list(sc.get("c0", c0)),
            "c1": list(sc.get("c1", c1)),
            "lut": sc.get("lut") or ch.color_lut,
            "parallax": float(sc.get("parallax", 0.035)),
        }
        if sc.get("beats"):
            scene_obj["beats"] = sc["beats"]
        co = sc.get("callout")
        if isinstance(co, dict):
            scene_obj["callout"] = {
                "trigger_word": co.get("trigger_word") if "trigger_word" in co else co.get("word", 0),
                "big": str(co.get("big", "")),
                "small": str(co.get("small", "")),
                **({"number": co["number"]} if "number" in co else {}),
                **({"compare": co["compare"]} if "compare" in co else {}),
            }
        compiled_scenes.append(scene_obj)

    keywords = extract_salient_keywords(
        narrations,
        extra=[str(k) for k in (raw.get("keywords") or [])],
    )
    out_filename = str(raw.get("out_filename") or f"{job_id}.mp4")

    job_json = {
        "job_id": job_id,
        "channel_slug": slug,
        "format": fmt,
        "language": lang,
        "title": title,
        "hook_banner": hook_banner,
        "hook_preset": str(raw.get("hook_preset") or ch.hook_preset),
        "progress_bar": str(raw.get("progress_bar") or theme.progress_bar_default),
        "disclosure_label": str(raw.get("disclosure_label", "")),
        "style_family": str(raw.get("style_family") or ch.style_archetype),
        "cta_variant": str(raw.get("cta_variant") or f"{slug}_compact_v1"),
        "out_filename": out_filename,
        "keywords": keywords,
        "sources": sources,
        "scenes": compiled_scenes,
    }
    (job_dir / "job.json").write_text(json.dumps(job_json, ensure_ascii=False, indent=2), "utf-8")

    # Hashtags & clean captions (Facebook strictly stripped of URLs)
    default_brand_tag = "#" + re.sub(r"[^A-Za-z0-9]", "", ch.brand_name)
    raw_tags = raw.get("hashtags") or [default_brand_tag, "#Shorts" if fmt != "long" else "#Documentary"]
    tags: list[str] = []
    for rt in raw_tags:
        t = str(rt).strip()
        if t and not t.startswith("#"):
            t = f"#{t}"
        if len(t) > 1 and t not in tags:
            tags.append(t)
    tag_str = " ".join(tags[:5])

    body_summary = " ".join(narrations[:2]).strip()
    if len(body_summary) > 220:
        body_summary = body_summary[:217].rsplit(" ", 1)[0] + "..."
    series_line = f"\n\nSeries: {raw['series_label']}" if raw.get("series_label") else ""
    src_block = "\n\nSources:\n" + "\n".join(f"- {s}" for s in sources) if sources else ""

    yt_desc = (
        f"{body_summary}{series_line}\n\n"
        f"Disclosure: Original educational animation. Synthetic narration. Illustrations, not to scale."
        f"{src_block}\n\n{tag_str}"
    ).strip()

    fb_base = re.sub(r"https?://\S+", "", f"{body_summary} {cta_q} {tag_str}").strip()
    fb_base = re.sub(r"\s{2,}", " ", fb_base)

    th_base = re.sub(r"https?://\S+", "", f"{narrations[0]} {cta_q}").strip()
    if len(th_base) > 420:
        th_base = th_base[:417].rsplit(" ", 1)[0] + "..."

    captions_json = {
        "youtube_title": title,
        "youtube_description": yt_desc,
        "pinned_first_comment": cta_q,
        "facebook_caption": fb_base,
        "threads_caption": th_base,
        "hashtags": tags[:5],
    }
    (pub_dir / "captions.json").write_text(json.dumps(captions_json, ensure_ascii=False, indent=2), "utf-8")

    notes = str(raw.get("notes") or "").strip()
    ledger_lines = [
        f"# Research Ledger: {job_id}",
        f"- Channel: `{slug}` ({ch.brand_name})",
        f"- Title: {title}",
        "",
        "## Primary Sources",
        *([f"- {s}" for s in sources] or ["- (Pending source citation)"]),
    ]
    if notes:
        ledger_lines.extend(["", "## Verified Notes", notes])
    (job_dir / "research-ledger.md").write_text("\n".join(ledger_lines) + "\n", "utf-8")

    meta = {"hook": hook_raw, "hook_b": raw.get("hook_b"), "fb_caption": fb_base}
    return job_dir, meta


async def produce_one_job_async(
    job_dir: Path,
    hook: str,
    *,
    hook_b: str | None = None,
    art_files: list[str] | None = None,
    fb_caption: str | None = None,
    offline_tts: bool = False,
    skip_hook_bake: bool = False,
    config_dir: Path | None = None,
) -> dict[str, Any]:
    """One-shot produce pipeline: optional art ingest + inline-hook single-pass render + cover + fast QA."""
    if art_files:
        art_dir = job_dir / "art"
        art_dir.mkdir(parents=True, exist_ok=True)
        for idx, src in enumerate(art_files, 1):
            with Image.open(Path(src)) as im:
                im.convert("RGB").save(art_dir / f"{idx:02d}.png")

    spec = VideoJobSpec.from_json(job_dir / "job.json")
    ch = get_channel(spec.channel_slug, config_dir=config_dir)
    accent_hex = _accent_hex(ch)
    will_inline_hook = (spec.format != "long") and ch.use_hook_intro_cover and not skip_hook_bake

    hook_rgba: Path | None = None
    if will_inline_hook:
        hook_rgba = generate_hook_title_rgba(
            job_dir,
            hook,
            language=spec.language,
            preset=ch.typography,
            accent=accent_hex,
        )
        out_p = Path(spec.out_filename)
        if not out_p.stem.endswith("-hooked"):
            spec.out_filename = f"{out_p.stem}-hooked.mp4"

    rep = await render_video_job(
        job_dir,
        spec,
        offline_tts=offline_tts,
        config_dir=config_dir,
        hook_overlay_rgba=hook_rgba,
        hook_overlay_secs=0.95,
        hook_overlay_fade_s=0.25,
    )
    vpath = job_dir / rep["file"]

    if rep["format"] == "long":
        cov_res = generate_longform_ab_thumbnails(
            job_dir,
            vpath,
            hook,
            hook_b or hook,
            language=rep["language"],
            preset=ch.typography,
            accent=accent_hex,
        )
        cover_rel = f"publishing/{Path(cov_res['thumb_a']).name}"
    else:
        cov = generate_short_cover(
            job_dir,
            vpath,
            hook,
            language=rep["language"],
            preset=ch.typography,
            accent=accent_hex,
        )
        cover_rel = f"publishing/{cov.name}"

    fb_cap = fb_caption
    cap_json = job_dir / "publishing" / "captions.json"
    if fb_cap is None and cap_json.exists():
        try:
            fb_cap = json.loads(cap_json.read_text("utf-8")).get("facebook_caption")
        except Exception:
            fb_cap = None

    qa = run_qa_gate(job_dir, fb_caption=fb_cap, config_dir=config_dir)
    return {
        "job_id": rep["job_id"],
        "channel_slug": rep["channel_slug"],
        "format": rep["format"],
        "file": rep["file"],
        "duration_seconds": qa["duration_seconds"],
        "voice": rep["voice"],
        "hook_baked": will_inline_hook,
        "passed": qa["passed"],
        "failures": qa["failures"],
        "integrated_lufs": qa["integrated_lufs"],
        "true_peak_dbtp": qa["true_peak_dbtp"],
        "pauses": qa["pauses"],
        "frame0_mean_luma": qa["frame0_mean_luma"],
        "qa_master_sheet": (qa.get("sheets") or {}).get("qa_master_sheet"),
        "cover": cover_rel,
    }


def produce_one_job(
    job_dir: Path,
    hook: str,
    *,
    hook_b: str | None = None,
    art_files: list[str] | None = None,
    fb_caption: str | None = None,
    offline_tts: bool = False,
    skip_hook_bake: bool = False,
    config_dir: Path | None = None,
) -> dict[str, Any]:
    return asyncio.run(
        produce_one_job_async(
            job_dir,
            hook,
            hook_b=hook_b,
            art_files=art_files,
            fb_caption=fb_caption,
            offline_tts=offline_tts,
            skip_hook_bake=skip_hook_bake,
            config_dir=config_dir,
        )
    )


def produce_batch(
    batch_spec: dict[str, Any] | list[dict[str, Any]],
    out_root: Path,
    *,
    offline_tts: bool = False,
    skip_hook_bake: bool = False,
    config_dir: Path | None = None,
    qa_sheet_path: Path | None = None,
) -> dict[str, Any]:
    """Compile and produce multiple compact jobs, outputting one combined batch-qa-sheet.jpg."""
    items = batch_spec if isinstance(batch_spec, list) else list(batch_spec.get("jobs") or [])
    if not items:
        raise ValueError("Batch spec contains no jobs")

    out_root.mkdir(parents=True, exist_ok=True)
    job_dirs: list[Path] = []
    summaries: list[dict[str, Any]] = []

    for raw in items:
        jd, meta = compile_compact_job(raw, out_root, config_dir=config_dir)
        job_dirs.append(jd)
        res = produce_one_job(
            jd,
            meta["hook"],
            hook_b=meta.get("hook_b"),
            fb_caption=meta.get("fb_caption"),
            offline_tts=offline_tts,
            skip_hook_bake=skip_hook_bake,
            config_dir=config_dir,
        )
        summaries.append(res)

    target_sheet = qa_sheet_path or (out_root / "batch-qa-sheet.jpg")
    build_batch_qa_sheet(job_dirs, target_sheet)

    compact_jobs = [
        {
            "job_id": s["job_id"],
            "channel_slug": s["channel_slug"],
            "file": s["file"],
            "duration_seconds": s["duration_seconds"],
            "hook_baked": s["hook_baked"],
            "passed": s["passed"],
            "failures": s["failures"],
            "integrated_lufs": s["integrated_lufs"],
        }
        for s in summaries
    ]
    return {
        "all_passed": all(s["passed"] for s in summaries),
        "count": len(summaries),
        "batch_qa_sheet": str(target_sheet),
        "jobs": compact_jobs,
    }


def submit_batch(
    targets: list[Path],
    server_url: str,
    api_secret: str = "",
) -> dict[str, Any]:
    """Submit all QA-passed job directories cleanly in one pass."""
    results: list[dict[str, Any]] = []
    submitted_ok = 0
    for jd in targets:
        qa_p = jd / "qa-technical.json"
        if not qa_p.exists():
            results.append({"job_dir": str(jd), "submitted": False, "error": "Missing qa-technical.json"})
            continue
        qa = json.loads(qa_p.read_text("utf-8"))
        if not qa.get("passed"):
            results.append(
                {
                    "job_dir": str(jd),
                    "submitted": False,
                    "error": f"QA failed: {qa.get('failures')}",
                }
            )
            continue
        try:
            resp = submit_job_to_server(jd, server_url, api_secret=api_secret)
            job_obj = resp.get("job") or {}
            submitted_ok += 1
            results.append(
                {
                    "job_dir": str(jd),
                    "submitted": True,
                    "id": job_obj.get("id"),
                    "content_id": job_obj.get("content_id"),
                    "status": job_obj.get("status"),
                    "mode": resp.get("mode"),
                }
            )
        except Exception as exc:
            results.append({"job_dir": str(jd), "submitted": False, "error": str(exc)})

    return {"submitted": submitted_ok, "total": len(targets), "results": results}


def dub_localize_batch(
    source_job_dir: Path,
    locales_spec: dict[str, Any] | list[dict[str, Any]],
    out_root: Path,
    *,
    offline_tts: bool = False,
    skip_hook_bake: bool = False,
    config_dir: Path | None = None,
    qa_sheet_path: Path | None = None,
) -> dict[str, Any]:
    """Localize an existing episode across distinct-language channels reusing source art/callouts."""
    src_job = json.loads((source_job_dir / "job.json").read_text("utf-8"))
    src_job_id = str(src_job["job_id"])
    src_lang2 = str(src_job.get("language") or "en").split("-")[0].lower()
    src_sources = list(src_job.get("sources") or [])
    src_scenes = list(src_job.get("scenes") or [])
    src_art_dir = source_job_dir / "art"
    if not src_art_dir.exists() or not any(src_art_dir.iterdir()):
        raise FileNotFoundError(f"Source art directory missing or empty: {src_art_dir}")

    src_sha = ""
    for meta_name in ("qa-technical.json", "render-report.json"):
        mp = source_job_dir / meta_name
        if mp.exists():
            try:
                src_sha = str(json.loads(mp.read_text("utf-8")).get("video_sha256") or "")
                if src_sha:
                    break
            except Exception:
                pass

    items = locales_spec if isinstance(locales_spec, list) else list(locales_spec.get("locales") or locales_spec.get("jobs") or [])
    if not items:
        raise ValueError("Locales spec contains no target channels")

    # Enforce YouTube 2026 & SlotGuard policy BEFORE rendering: reject same-language or duplicate-language targets
    seen_langs: set[str] = {src_lang2}
    resolved_targets: list[tuple[dict[str, Any], ChannelConfig, str]] = []
    for loc in items:
        slug = str(loc.get("channel") or loc.get("channel_slug") or "").strip()
        if not slug:
            raise ValueError("Locale entry missing 'channel'")
        ch = get_channel(slug, config_dir=config_dir)
        tgt_lang2 = str(loc.get("language") or ch.language).split("-")[0].lower()
        if tgt_lang2 == src_lang2:
            raise ValueError(
                f"YouTube policy blocked same-language reuse: '{slug}' ({tgt_lang2}) matches source '{src_job_id}' ({src_lang2})"
            )
        if tgt_lang2 in seen_langs:
            raise ValueError(
                f"YouTube policy blocked duplicate target language '{tgt_lang2}' on channel '{slug}' within same dub batch"
            )
        seen_langs.add(tgt_lang2)
        resolved_targets.append((loc, ch, tgt_lang2))

    out_root.mkdir(parents=True, exist_ok=True)
    job_dirs: list[Path] = []
    summaries: list[dict[str, Any]] = []
    seen_hashes: set[str] = {src_sha} if src_sha else set()

    for loc, ch, tgt_lang2 in resolved_targets:
        slug = ch.slug
        tgt_job_id = str(loc.get("job_id") or f"{slug}-{src_job_id}").strip()
        loc_scenes_in = list(loc.get("scenes") or [])
        if len(loc_scenes_in) != len(src_scenes):
            raise ValueError(
                f"Locale '{slug}' scenes count ({len(loc_scenes_in)}) must match source scenes count ({len(src_scenes)})"
            )

        compiled_loc_scenes: list[dict[str, Any]] = []
        for s_src, s_loc in zip(src_scenes, loc_scenes_in):
            sc_obj: dict[str, Any] = {
                "text": s_loc.get("text") or s_loc.get("narration") or "",
                "img": s_loc.get("img") or s_loc.get("image_key") or s_src.get("image_key"),
                "heading": s_loc.get("heading") or "",
                "chapter_title": s_loc.get("chapter_title") if "chapter_title" in s_loc else s_src.get("chapter_title"),
                "z0": s_loc.get("z0", s_src.get("z0", 1.06)),
                "z1": s_loc.get("z1", s_src.get("z1", 1.14)),
                "c0": s_loc.get("c0", s_src.get("c0", [0.5, 0.54])),
                "c1": s_loc.get("c1", s_src.get("c1", [0.5, 0.51])),
                "parallax": s_loc.get("parallax", s_src.get("parallax", 0.035)),
            }
            if s_loc.get("transition"):
                sc_obj["transition"] = s_loc["transition"]
            if isinstance(s_src.get("callout"), dict):
                co_src = s_src["callout"]
                sc_obj["callout"] = {
                    "trigger_word": s_loc.get("callout_word", co_src.get("trigger_word", 0)),
                    "big": str(s_loc.get("callout_big", co_src.get("big", ""))),
                    "small": str(s_loc.get("callout_small", co_src.get("small", ""))),
                    **({"number": co_src["number"]} if "number" in co_src else {}),
                    **({"compare": co_src["compare"]} if "compare" in co_src else {}),
                }
            compiled_loc_scenes.append(sc_obj)

        compact_payload: dict[str, Any] = {
            "job_id": tgt_job_id,
            "channel": slug,
            "format": loc.get("format") or src_job.get("format") or ch.default_format,
            "language": loc.get("language") or ch.language,
            "title": loc["title"],
            "hook": loc.get("hook") or loc["title"],
            "cta_question": loc.get("cta_question") or loc.get("cta") or "Comment below?",
            "cta_variant": str(loc.get("cta_variant") or f"{slug}_dub_{tgt_lang2}_v1"),
            "sources": loc.get("sources") or src_sources,
            "scenes": compiled_loc_scenes,
            **({"keywords": loc["keywords"]} if loc.get("keywords") else {}),
            **({"hashtags": loc["hashtags"]} if loc.get("hashtags") else {}),
            **({"series_label": loc["series_label"]} if loc.get("series_label") else {}),
            "notes": loc.get("notes") or f"Localized dub of {src_job_id} ({src_lang2} -> {tgt_lang2}) reusing clean art plates.",
        }

        jd, meta = compile_compact_job(compact_payload, out_root, config_dir=config_dir)
        tgt_art_dir = jd / "art"
        tgt_art_dir.mkdir(parents=True, exist_ok=True)
        for art_file in sorted(src_art_dir.iterdir()):
            if art_file.is_file():
                shutil.copy2(art_file, tgt_art_dir / art_file.name)

        res = produce_one_job(
            jd,
            meta["hook"],
            hook_b=meta.get("hook_b"),
            fb_caption=meta.get("fb_caption"),
            offline_tts=offline_tts,
            skip_hook_bake=skip_hook_bake,
            config_dir=config_dir,
        )

        qa_data = json.loads((jd / "qa-technical.json").read_text("utf-8"))
        vid_sha = str(qa_data.get("video_sha256") or "")
        if not vid_sha or vid_sha in seen_hashes:
            raise RuntimeError(
                f"YouTube policy violation: duplicate or empty video_sha256 for '{slug}' ({vid_sha[:12]})"
            )
        seen_hashes.add(vid_sha)

        job_dirs.append(jd)
        summaries.append({**res, "video_sha256": vid_sha})

    target_sheet = qa_sheet_path or (out_root / "batch-qa-sheet.jpg")
    build_batch_qa_sheet(job_dirs, target_sheet)

    return {
        "all_passed": all(s["passed"] for s in summaries),
        "source_job_id": src_job_id,
        "source_language": src_lang2,
        "count": len(summaries),
        "unique_sha256_verified": True,
        "batch_qa_sheet": str(target_sheet),
        "jobs": [
            {
                "job_id": s["job_id"],
                "channel_slug": s["channel_slug"],
                "file": s["file"],
                "duration_seconds": s["duration_seconds"],
                "hook_baked": s["hook_baked"],
                "passed": s["passed"],
                "failures": s["failures"],
                "integrated_lufs": s["integrated_lufs"],
                "video_sha256": s["video_sha256"],
            }
            for s in summaries
        ],
    }
