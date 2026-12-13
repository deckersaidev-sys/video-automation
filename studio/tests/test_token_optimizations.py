from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageDraw

STUDIO_DIR = Path(__file__).resolve().parents[1]


def _run_cli(*args: str) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    env["PYTHONPATH"] = str(STUDIO_DIR)
    return subprocess.run(
        [sys.executable, "-m", "curionila_engine.cli", *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=env,
        check=False,
    )


def _make_bright_art(path: Path, color: tuple[int, int, int], accent: tuple[int, int, int]) -> None:
    im = Image.new("RGB", (540, 960), color)
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((120, 260, 420, 680), radius=36, fill=accent)
    im.save(path)


def test_next_brief_single_channel_is_compact() -> None:
    res = _run_cli("next-brief", "voxelwhy")
    assert res.returncode == 0, res.stderr
    raw = res.stdout.strip()
    assert len(raw.encode("utf-8")) < 2000
    data = json.loads(raw)
    assert data["slug"] == "voxelwhy"
    assert data["use_hook_intro_cover"] is True
    assert len(data["next_todo_ideas"]) >= 1
    assert data["voice"] == "en-US-ChristopherNeural"


def test_next_brief_all_12_channels() -> None:
    res = _run_cli("next-brief")
    assert res.returncode == 0, res.stderr
    data = json.loads(res.stdout.strip())
    assert len(data) == 12
    assert "curionila-main" in data
    assert "voxelwhy" in data
    assert data["curionila-main"]["use_hook_intro_cover"] is False
    assert data["voxelwhy"]["use_hook_intro_cover"] is True


def test_produce_one_shot_and_master_qa_sheet(tmp_path: Path) -> None:
    src_art1 = tmp_path / "gen_1.png"
    src_art2 = tmp_path / "gen_2.png"
    _make_bright_art(src_art1, (65, 165, 210), (255, 210, 90))
    _make_bright_art(src_art2, (55, 120, 185), (105, 235, 210))

    job_dir = tmp_path / "job_fast"
    (job_dir / "publishing").mkdir(parents=True)
    (job_dir / "publishing" / "captions.json").write_text(
        json.dumps({"facebook_caption": "Clean caption with zero URLs. Comment YES or NO! #VoxelWhy"}),
        "utf-8",
    )

    spec = {
        "job_id": "test-fast-produce",
        "channel_slug": "voxelwhy",
        "format": "short",
        "language": "en-US",
        "title": "Why does fast QA work?",
        "hook_banner": "FAST TEST",
        "hook_preset": "mystery_meter",
        "out_filename": "fast-test.mp4",
        "keywords": ["fast", "brain", "delay"],
        "scenes": [
            {
                "narration": "Test your hand right now. Wait! What happens?",
                "image_key": "01",
                "heading": "TRY IT",
                "transition": "zoom_punch_cut",
            },
            {
                "narration": "Your brain predicts touch. Delay fools it!",
                "image_key": "02",
                "heading": "FOOLED IT",
                "transition": "whip_pan",
            },
        ],
    }
    (job_dir / "job.json").write_text(json.dumps(spec), "utf-8")

    res = _run_cli(
        "produce",
        str(job_dir),
        "--hook",
        "FAST TEST|WORKFLOW",
        "--art-files",
        str(src_art1),
        str(src_art2),
        "--offline-tts",
    )
    assert res.returncode == 0, f"STDOUT: {res.stdout}\nSTDERR: {res.stderr}"
    raw = res.stdout.strip()
    assert len(raw.encode("utf-8")) < 1000

    out = json.loads(raw)
    assert out["passed"] is True
    assert out["failures"] == []
    assert out["hook_baked"] is True
    assert out["file"] == "fast-test-hooked.mp4"
    assert out["qa_master_sheet"] == "qa-master-sheet.jpg"
    assert (job_dir / "art" / "01.png").exists()
    assert (job_dir / "art" / "02.png").exists()

    master_path = job_dir / "qa-master-sheet.jpg"
    assert master_path.exists()
    with Image.open(master_path) as master_im:
        assert master_im.width == 1440
