from __future__ import annotations

import argparse
import asyncio
import json
import os
from pathlib import Path

from PIL import Image

from .bridge_longform import generate_companion_shorts
from .channel_themes import get_channel_theme
from .config_loader import ChannelConfig, get_channel, load_channels, load_experiments, load_playbook
from .covers import bake_hook_intro, generate_hook_title_rgba, generate_longform_ab_thumbnails, generate_short_cover
from .polls_pack import generate_poll_pack
from .publisher_client import submit_job_to_server, submit_poll_pack_to_server
from .qa_gate import run_qa_gate
from .renderer import VideoJobSpec, _accent_for_channel, render_video_job


def _accent_hex_for_channel(ch: ChannelConfig) -> str:
    r, g, b = _accent_for_channel(ch)
    return f"#{r:02X}{g:02X}{b:02X}"


def _build_channel_brief(slug: str | None, config_dir: Path | None = None) -> dict:
    pb = load_playbook(config_dir=config_dir)
    pb_channels = pb.get("channels") or {}
    if slug:
        ch = get_channel(slug, config_dir=config_dir)
        theme = get_channel_theme(ch)
        exps = load_experiments(config_dir=config_dir)
        lang_short = ch.language.split("-")[0].lower()
        voice = ch.voices.get(lang_short) or next(iter(ch.voices.values()), "")
        ch_pb = pb_channels.get(ch.slug) or {}
        ideas = [i for i in (ch_pb.get("ideas") or []) if i.get("status") in ("todo", "rolling")][:3]
        active_exps = [
            {"id": e["id"], "variable": e["variable"], "arms": e["arms"]}
            for e in (exps.get("active") or [])
            if e.get("channel_slug") == ch.slug
        ]
        return {
            "slug": ch.slug,
            "brand_name": ch.brand_name,
            "youtube_handle": ch.youtube_handle,
            "language": ch.language,
            "default_format": ch.default_format,
            "aspect_ratio": ch.aspect_ratio,
            "target_duration_s": ch.target_duration_s,
            "voice": voice,
            "voices": ch.voices,
            "style_archetype": ch.style_archetype,
            "caption_style": theme.caption_style,
            "beat_interval_s": theme.auto_beat_interval_s,
            "art_direction": theme.art_prompt_direction,
            "typography": ch.typography,
            "color_lut": ch.color_lut,
            "music_mood": ch.music_mood,
            "hook_preset": ch.hook_preset,
            "use_hook_intro_cover": ch.use_hook_intro_cover,
            "pin_first_comment": ch.pin_first_comment,
            "destinations": sorted(ch.destinations.keys()),
            "series": ch_pb.get("series", ""),
            "next_todo_ideas": ideas,
            "active_experiments": active_exps,
        }

    reg = load_channels(config_dir=config_dir)
    summary: dict[str, dict] = {}
    for ch_slug, ch in reg.channels.items():
        ch_pb = pb_channels.get(ch_slug) or {}
        first_idea = next((i for i in (ch_pb.get("ideas") or []) if i.get("status") in ("todo", "rolling")), None)
        summary[ch_slug] = {
            "language": ch.language,
            "default_format": ch.default_format,
            "priority": ch.priority,
            "use_hook_intro_cover": ch.use_hook_intro_cover,
            "next_idea": first_idea.get("idea") if isinstance(first_idea, dict) else None,
        }
    return summary


def main() -> int:
    ap = argparse.ArgumentParser(description="CurioNila Studio CLI")
    sub = ap.add_subparsers(dest="cmd", required=True)

    nb = sub.add_parser("next-brief", help="Print compact channel config + next playbook ideas + experiments JSON")
    nb.add_argument("channel", nargs="?", default=None)
    nb.add_argument("--config-dir", type=Path, default=None)

    pr = sub.add_parser("produce", help="Ingest art, render, build cover/hook intro, run QA, and emit compact summary")
    pr.add_argument("job_dir", type=Path)
    pr.add_argument("--hook", required=True)
    pr.add_argument("--hook-b", default=None)
    pr.add_argument("--art-files", nargs="*", default=None)
    pr.add_argument("--fb-caption", default=None)
    pr.add_argument("--offline-tts", action="store_true")
    pr.add_argument("--skip-hook-bake", action="store_true")

    r = sub.add_parser("render", help="Render a job directory containing job.json and art/")
    r.add_argument("job_dir", type=Path)
    r.add_argument("--preview", action="store_true")
    r.add_argument("--offline-tts", action="store_true")

    q = sub.add_parser("qa", help="Run automated QA gate on a rendered job directory")
    q.add_argument("job_dir", type=Path)
    q.add_argument("--fb-caption", default=None)

    c = sub.add_parser("cover", help="Generate 9:16 cover + optional top-sky hook bake, or 16:9 A/B thumbs")
    c.add_argument("job_dir", type=Path)
    c.add_argument("--hook", required=True)
    c.add_argument("--hook-b", default=None)
    c.add_argument("--bake-hook-secs", type=float, default=0.0)

    p = sub.add_parser("poll-pack", help="Generate 4-image YouTube Community Poll + Threads Poll pack")
    p.add_argument("out_dir", type=Path)
    p.add_argument("--channel", required=True)
    p.add_argument("--question", required=True)
    p.add_argument("--options-json", required=True)

    b = sub.add_parser("bridge-longform", help="Generate companion 9:16 teaser Shorts from a 16:9 job")
    b.add_argument("longform_dir", type=Path)
    b.add_argument("out_root", type=Path)
    b.add_argument("--count", type=int, default=2)

    s = sub.add_parser("submit", help="Upload artifacts & submit QA-passed job to Node studio server")
    s.add_argument("job_dir", type=Path)
    s.add_argument("--server", default=os.environ.get("STUDIO_SERVER_URL", "http://127.0.0.1:4007"))
    s.add_argument("--secret", default=os.environ.get("STUDIO_API_SECRET", ""))

    sp = sub.add_parser("submit-poll", help="Upload & submit poll pack to Node studio server")
    sp.add_argument("poll_dir", type=Path)
    sp.add_argument("--server", default=os.environ.get("STUDIO_SERVER_URL", "http://127.0.0.1:4007"))
    sp.add_argument("--secret", default=os.environ.get("STUDIO_API_SECRET", ""))

    args = ap.parse_args()

    if args.cmd == "next-brief":
        brief = _build_channel_brief(args.channel, config_dir=args.config_dir)
        print(json.dumps(brief, ensure_ascii=False, separators=(",", ":")))
        return 0

    if args.cmd == "produce":
        if args.art_files:
            art_dir = args.job_dir / "art"
            art_dir.mkdir(parents=True, exist_ok=True)
            for idx, src in enumerate(args.art_files, 1):
                with Image.open(Path(src)) as im:
                    im.convert("RGB").save(art_dir / f"{idx:02d}.png")

        spec = VideoJobSpec.from_json(args.job_dir / "job.json")
        ch = get_channel(spec.channel_slug)
        accent_hex = _accent_hex_for_channel(ch)
        rep = asyncio.run(render_video_job(args.job_dir, spec, offline_tts=args.offline_tts))
        vpath = args.job_dir / rep["file"]
        hook_baked = False
        if rep["format"] == "long":
            cov_res = generate_longform_ab_thumbnails(
                args.job_dir,
                vpath,
                args.hook,
                args.hook_b or args.hook,
                language=rep["language"],
                preset=ch.typography,
                accent=accent_hex,
            )
            cover_rel = f"publishing/{Path(cov_res['thumb_a']).name}"
        else:
            cov = generate_short_cover(
                args.job_dir,
                vpath,
                args.hook,
                language=rep["language"],
                preset=ch.typography,
                accent=accent_hex,
            )
            cover_rel = f"publishing/{cov.name}"
            if ch.use_hook_intro_cover and not args.skip_hook_bake:
                baked = vpath.with_name(vpath.stem + "-hooked.mp4")
                hook_rgba = generate_hook_title_rgba(
                    args.job_dir,
                    args.hook,
                    language=rep["language"],
                    preset=ch.typography,
                    accent=accent_hex,
                )
                bake_hook_intro(vpath, hook_rgba, baked, secs=0.95, fade_out_s=0.25)
                src_srt = vpath.with_suffix(".srt")
                if src_srt.exists():
                    baked.with_suffix(".srt").write_text(src_srt.read_text("utf-8-sig"), "utf-8-sig")
                rep["file"] = baked.name
                (args.job_dir / "render-report.json").write_text(json.dumps(rep, ensure_ascii=False, indent=2), "utf-8")
                hook_baked = True

        fb_cap = args.fb_caption
        cap_json = args.job_dir / "publishing" / "captions.json"
        if fb_cap is None and cap_json.exists():
            try:
                fb_cap = json.loads(cap_json.read_text("utf-8")).get("facebook_caption")
            except Exception:
                fb_cap = None

        qa = run_qa_gate(args.job_dir, fb_caption=fb_cap)
        compact = {
            "job_id": rep["job_id"],
            "channel_slug": rep["channel_slug"],
            "format": rep["format"],
            "file": rep["file"],
            "duration_seconds": qa["duration_seconds"],
            "voice": rep["voice"],
            "hook_baked": hook_baked,
            "passed": qa["passed"],
            "failures": qa["failures"],
            "integrated_lufs": qa["integrated_lufs"],
            "true_peak_dbtp": qa["true_peak_dbtp"],
            "pauses": qa["pauses"],
            "frame0_mean_luma": qa["frame0_mean_luma"],
            "qa_master_sheet": (qa.get("sheets") or {}).get("qa_master_sheet"),
            "cover": cover_rel,
        }
        print(json.dumps(compact, ensure_ascii=False, separators=(",", ":")))
        return 0 if qa["passed"] else 2

    if args.cmd == "render":
        spec = VideoJobSpec.from_json(args.job_dir / "job.json")
        res = asyncio.run(render_video_job(args.job_dir, spec, offline_tts=args.offline_tts, preview_only=args.preview))
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    if args.cmd == "qa":
        res = run_qa_gate(args.job_dir, fb_caption=args.fb_caption)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res["passed"] else 2

    if args.cmd == "cover":
        rep = json.loads((args.job_dir / "render-report.json").read_text("utf-8"))
        ch = get_channel(rep["channel_slug"])
        accent_hex = _accent_hex_for_channel(ch)
        vpath = args.job_dir / rep["file"]
        if rep["format"] == "long":
            res = generate_longform_ab_thumbnails(
                args.job_dir,
                vpath,
                args.hook,
                args.hook_b or args.hook,
                language=rep["language"],
                preset=ch.typography,
                accent=accent_hex,
            )
            print(json.dumps({k: str(v) for k, v in res.items()}, indent=2))
        else:
            cov = generate_short_cover(
                args.job_dir,
                vpath,
                args.hook,
                language=rep["language"],
                preset=ch.typography,
                accent=accent_hex,
            )
            if args.bake_hook_secs > 0:
                baked = vpath.with_name(vpath.stem + "-hooked.mp4")
                hook_rgba = generate_hook_title_rgba(
                    args.job_dir,
                    args.hook,
                    language=rep["language"],
                    preset=ch.typography,
                    accent=accent_hex,
                )
                bake_hook_intro(
                    vpath,
                    hook_rgba,
                    baked,
                    secs=args.bake_hook_secs,
                    fade_out_s=min(0.25, args.bake_hook_secs * 0.3),
                )
                src_srt = vpath.with_suffix(".srt")
                if src_srt.exists():
                    baked.with_suffix(".srt").write_text(src_srt.read_text("utf-8-sig"), "utf-8-sig")
                rep["file"] = baked.name
                (args.job_dir / "render-report.json").write_text(json.dumps(rep, ensure_ascii=False, indent=2), "utf-8")
                print(json.dumps({"cover": str(cov), "hooked_video": str(baked)}, indent=2))
            else:
                print(json.dumps({"cover": str(cov)}, indent=2))
        return 0

    if args.cmd == "poll-pack":
        opts = json.loads(args.options_json)
        res = generate_poll_pack(args.out_dir, args.channel, args.question, opts)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    if args.cmd == "bridge-longform":
        paths = generate_companion_shorts(args.longform_dir, args.out_root, count=args.count)
        print(json.dumps([str(x) for x in paths], indent=2))
        return 0

    if args.cmd == "submit":
        res = submit_job_to_server(args.job_dir, args.server, api_secret=args.secret)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    if args.cmd == "submit-poll":
        res = submit_poll_pack_to_server(args.poll_dir, args.server, api_secret=args.secret)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
