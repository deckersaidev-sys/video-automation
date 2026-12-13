from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .config_loader import get_channel


def generate_companion_shorts(
    longform_job_dir: Path,
    out_root: Path,
    count: int = 2,
    config_dir: Path | None = None,
) -> list[Path]:
    """
    Reads a 16:9 long-form render-report.json and produces 2-3 companion 9:16 teaser
    Short specs linked back via YouTube Related Video + default playlist.
    """
    report = json.loads((longform_job_dir / "render-report.json").read_text("utf-8"))
    if report.get("format") != "long":
        raise ValueError("Source job must be format='long'")

    ch = get_channel(report["channel_slug"], config_dir=config_dir)
    scenes = report.get("scenes", [])
    if not scenes:
        raise ValueError("Long-form render-report has no scenes")

    created: list[Path] = []
    chunk_size = max(2, len(scenes) // max(1, count))
    for i in range(count):
        start_idx = min(i * chunk_size, max(0, len(scenes) - 2))
        subset = scenes[start_idx : start_idx + min(3, len(scenes) - start_idx)]
        short_id = f"{report['job_id']}-short-{i + 1}"
        short_dir = out_root / short_id
        short_dir.mkdir(parents=True, exist_ok=True)

        # Copy or link existing art directory reference
        short_scenes = []
        for idx, sc in enumerate(subset):
            nar = sc["narration"]
            if idx == len(subset) - 1:
                nar = f"{nar} Want the full breakdown? Tap the related video below!"
            short_scenes.append(
                {
                    "narration": nar,
                    "image_key": sc.get("image_key", f"{start_idx + idx + 1:02d}"),
                    "heading": sc.get("heading", ""),
                    "transition": "whip_pan" if idx > 0 else "crossfade",
                }
            )

        spec = {
            "job_id": short_id,
            "channel_slug": ch.slug,
            "format": "short",
            "language": report.get("language", ch.language),
            "title": f"{report.get('title', 'Did you know?')} (Part {i + 1})?".replace("(Part", "part").rstrip("?") + "?",
            "hook_banner": subset[0].get("heading") or "WAIT FOR IT",
            "hook_preset": ch.hook_preset,
            "out_filename": f"{short_id}.mp4",
            "parent_longform_job_id": report["job_id"],
            "related_video_bridge": True,
            "target_playlist": ch.default_playlist,
            "delay_hours_after_longform": (ch.companion_short_bridge.delay_hours_after_longform if ch.companion_short_bridge else 14) + i * 24,
            "scenes": short_scenes,
        }
        spec_path = short_dir / "job.json"
        spec_path.write_text(json.dumps(spec, ensure_ascii=False, indent=2), "utf-8")
        created.append(spec_path)

    return created
