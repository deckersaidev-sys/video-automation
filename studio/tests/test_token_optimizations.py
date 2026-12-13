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


def test_submit_job_autoloads_captions_hashtags_and_sources(tmp_path: Path, monkeypatch) -> None:
    from curionila_engine import publisher_client

    job_dir = tmp_path / "job_submit_meta"
    pub_dir = job_dir / "publishing"
    pub_dir.mkdir(parents=True)

    mp4 = job_dir / "clip-hooked.mp4"
    mp4.write_bytes(b"mp4bytes")
    cover = pub_dir / "cover-en.png"
    cover.write_bytes(b"pngbytes")
    master_jpg = job_dir / "qa-master-sheet.jpg"
    master_jpg.write_bytes(b"jpgbytes")

    (job_dir / "job.json").write_text(
        json.dumps(
            {
                "job_id": "job-submit-meta",
                "channel_slug": "voxelwhy",
                "format": "short",
                "language": "en-US",
                "title": "Why does ice float?",
                "keywords": ["ice", "water", "density"],
                "sources": ["NASA Earth Observatory", "USGS Water Science School"],
                "scenes": [],
            }
        ),
        "utf-8",
    )
    (pub_dir / "captions.json").write_text(
        json.dumps(
            {
                "facebook_caption": "Most solids sink, yet ice floats. #VoxelWhy #ScienceFacts",
                "youtube_description": "Full explanation. #VoxelWhy #ScienceFacts #Physics",
                "pinned_first_comment": "Did you know ice expands ~9% when freezing?",
            }
        ),
        "utf-8",
    )
    (job_dir / "render-report.json").write_text(
        json.dumps(
            {
                "job_id": "job-submit-meta",
                "channel_slug": "voxelwhy",
                "format": "short",
                "language": "en",
                "title": "Why does ice float?",
                "file": mp4.name,
                "style": "voxel-3d-micro-explainers",
                "hook_preset": "mystery_meter",
            }
        ),
        "utf-8",
    )
    (job_dir / "qa-technical.json").write_text(
        json.dumps(
            {
                "passed": True,
                "duration_seconds": 32.0,
                "video_sha256": "abc123",
                "script_sha256": "def456",
                "sheets": {"qa_master_sheet": "qa-master-sheet.jpg"},
            }
        ),
        "utf-8",
    )

    monkeypatch.setattr(
        publisher_client,
        "upload_media_file",
        lambda path, key: f"https://cdn.example.invalid/{key}",
    )
    captured: dict = {}

    class DummyResp:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict:
            return {"mode": "pending_review", "job": {"id": 1}}

    def fake_post(url: str, json: dict, headers: dict, timeout: int):
        captured["url"] = url
        captured["payload"] = json
        captured["headers"] = headers
        return DummyResp()

    monkeypatch.setattr(publisher_client.requests, "post", fake_post)

    res = publisher_client.submit_job_to_server(job_dir, "https://studio.vantalume.com", api_secret="sec")
    assert res["mode"] == "pending_review"
    p = captured["payload"]
    assert "Most solids sink, yet ice floats." in p["caption"]
    assert "Did you know ice expands ~9% when freezing?" in p["caption"]
    assert p["hashtags"] == ["#VoxelWhy", "#ScienceFacts", "#Physics"]
    assert p["sources"] == ["NASA Earth Observatory", "USGS Water Science School"]
    assert captured["headers"]["x-studio-secret"] == "sec"
