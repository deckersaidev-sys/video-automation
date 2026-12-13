from __future__ import annotations

import argparse
import asyncio
import json
import os
from pathlib import Path

from .bridge_longform import generate_companion_shorts
from .covers import bake_hook_intro, generate_longform_ab_thumbnails, generate_short_cover
from .polls_pack import generate_poll_pack
from .publisher_client import submit_job_to_server, submit_poll_pack_to_server
from .qa_gate import run_qa_gate
from .renderer import VideoJobSpec, render_video_job


def main() -> int:
    ap = argparse.ArgumentParser(description="CurioNila Studio CLI")
    sub = ap.add_subparsers(dest="cmd", required=True)

    r = sub.add_parser("render", help="Render a job directory containing job.json and art/")
    r.add_argument("job_dir", type=Path)
    r.add_argument("--preview", action="store_true")
    r.add_argument("--offline-tts", action="store_true")

    q = sub.add_parser("qa", help="Run automated QA gate on a rendered job directory")
    q.add_argument("job_dir", type=Path)
    q.add_argument("--fb-caption", default=None)

    c = sub.add_parser("cover", help="Generate 9:16 cover + optional 0.7s hook bake, or 16:9 A/B thumbs")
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
        vpath = args.job_dir / rep["file"]
        if rep["format"] == "long":
            res = generate_longform_ab_thumbnails(
                args.job_dir, vpath, args.hook, args.hook_b or args.hook, language=rep["language"]
            )
            print(json.dumps({k: str(v) for k, v in res.items()}, indent=2))
        else:
            cov = generate_short_cover(args.job_dir, vpath, args.hook, language=rep["language"])
            if args.bake_hook_secs > 0:
                baked = vpath.with_name(vpath.stem + "-hooked.mp4")
                bake_hook_intro(vpath, cov, baked, secs=args.bake_hook_secs)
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
