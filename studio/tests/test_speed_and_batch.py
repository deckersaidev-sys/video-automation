from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest
from PIL import Image, ImageDraw

from curionila_engine.covers import generate_hook_title_rgba
from curionila_engine.fast_batch import compile_compact_job, dub_localize_batch, produce_one_job
from curionila_engine.motion_gfx import draw_progress_bar_inplace
from curionila_engine.renderer import SceneSpec, VideoJobSpec, render_video_job
from curionila_engine.typography import CAPTION_STOPWORDS

STUDIO_DIR = Path(__file__).resolve().parents[1]


def _make_bright_art(path: Path, bg: tuple[int, int, int], fg: tuple[int, int, int]) -> None:
    im = Image.new("RGB", (540, 960), bg)
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((110, 260, 430, 680), radius=32, fill=fg)
    im.save(path)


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


def test_draw_progress_bar_inplace_draws_vertical_and_horizontal() -> None:
    vframe = np.zeros((1920, 1080, 3), dtype=np.uint8)
    draw_progress_bar_inplace(vframe, 0.5, accent_rgb=(0.0, 0.9, 1.0))
    assert vframe[166:174, 56:500, 2].mean() > 180
    assert vframe[166:174, 700:1020].mean() < 40
    assert vframe[100:150, 56:500].max() == 0

    hframe = np.zeros((1080, 1920, 3), dtype=np.uint8)
    draw_progress_bar_inplace(hframe, 0.75, accent_rgb=(1.0, 0.8, 0.1))
    assert hframe[18:26, 96:1200, 0].mean() > 180
    assert hframe[60:90, 96:1200].max() == 0


def test_inline_hook_overlay_renders_top_sky_and_fades(tmp_path: Path) -> None:
    art_dir = tmp_path / "art"
    art_dir.mkdir(parents=True)
    _make_bright_art(art_dir / "01.png", (45, 95, 145), (220, 160, 60))

    hook_rgba = generate_hook_title_rgba(
        tmp_path,
        "SKY HOOK|TEST TITLE",
        language="en-US",
        preset="voxel_block",
        accent="#5CE0F6",
    )
    spec = VideoJobSpec(
        job_id="inline-hook-test",
        channel_slug="voxelwhy",
        format="short",
        language="en-US",
        title="Sky hook test",
        scenes=[SceneSpec(narration="Brain predicts touch. Delay fools it.", image_key="01")],
    )
    dir_with = tmp_path / "with_hook"
    dir_no = tmp_path / "no_hook"
    for d in (dir_with, dir_no):
        (d / "art").mkdir(parents=True)
        _make_bright_art(d / "art" / "01.png", (45, 95, 145), (220, 160, 60))

    rep_with = asyncio.run(render_video_job(dir_with, spec, offline_tts=True, preview_only=True, hook_overlay_rgba=hook_rgba))
    rep_no = asyncio.run(render_video_job(dir_no, spec, offline_tts=True, preview_only=True))

    p0_with = np.asarray(Image.open(rep_with["previews"][0]))
    p0_no = np.asarray(Image.open(rep_no["previews"][0]))
    p2_with = np.asarray(Image.open(rep_with["previews"][2]))
    p2_no = np.asarray(Image.open(rep_no["previews"][2]))

    # Top sky region changed at t=0.4s (< 0.95s)
    sky_diff_t0 = float(np.mean(np.abs(p0_with[185:440, 100:980].astype(np.float32) - p0_no[185:440, 100:980].astype(np.float32))))
    # After hook_overlay_secs (preview[2] is 62% of duration), top sky is clean again
    sky_diff_t2 = float(np.mean(np.abs(p2_with[185:440, 100:980].astype(np.float32) - p2_no[185:440, 100:980].astype(np.float32))))
    assert sky_diff_t0 > 5.0
    assert sky_diff_t2 < 0.5


def test_compile_compact_job_and_keywords_and_clean_captions(tmp_path: Path) -> None:
    src_art = tmp_path / "a1.png"
    _make_bright_art(src_art, (70, 140, 190), (245, 200, 80))

    compact = {
        "job_id": "compact-test-01",
        "channel": "curionila-main",
        "title": "¿Por qué el cerebro bloquea tu propia risa?",
        "hook": "NO PUEDES|HACERTE COSQUILLAS",
        "cta_question": "¿Quién te hace más cosquillas",
        "sources": ["Blakemore 1998 https://pubmed.ncbi.nlm.nih.gov/10943682/"],
        "art_files": [str(src_art)],
        "scenes": [
            {"text": "Intenta tocar la palma con tu dedo ahora mismo.", "img": "01"},
            {"text": "El cerebelo silencia el toque por 200 milisegundos.", "img": "01", "callout": {"word": "200", "big": "200 ms", "small": "RETRASO", "number": 200}},
            {"text": "Comenta quién te hace más cosquillas.", "img": "01"},
        ],
    }
    assert len(json.dumps(compact, ensure_ascii=False).encode("utf-8")) < 800

    jd, _ = compile_compact_job(compact, tmp_path / "out")
    job_obj = json.loads((jd / "job.json").read_text("utf-8"))
    caps_obj = json.loads((jd / "publishing" / "captions.json").read_text("utf-8"))
    ledger = (jd / "research-ledger.md").read_text("utf-8")

    assert all(k.lower() not in CAPTION_STOPWORDS for k in job_obj["keywords"])
    assert "200" in job_obj["keywords"]
    assert "trigger_word" in job_obj["scenes"][1]["callout"]
    assert "?" in caps_obj["pinned_first_comment"]
    assert "http" not in caps_obj["facebook_caption"].lower()
    assert "pubmed" in ledger.lower()


def test_next_brief_multi_slug_compact() -> None:
    res = _run_cli("next-brief", "voxelwhy", "curionila-pets", "curionila-casos")
    assert res.returncode == 0, res.stderr
    raw = res.stdout.strip()
    assert len(raw.encode("utf-8")) < 2600
    data = json.loads(raw)
    assert set(data.keys()) == {"voxelwhy", "curionila-pets", "curionila-casos"}


def test_produce_batch_end_to_end_offline(tmp_path: Path) -> None:
    a1 = tmp_path / "art1.png"
    a2 = tmp_path / "art2.png"
    _make_bright_art(a1, (60, 150, 200), (255, 205, 85))
    _make_bright_art(a2, (80, 120, 175), (230, 130, 75))

    out_root = tmp_path / "outputs"
    batch_file = tmp_path / "batch.json"
    batch_spec = {
        "jobs": [
            {
                "job_id": "batch-voxel-01",
                "channel": "voxelwhy",
                "title": "Why does ice float?",
                "hook": "ICE FLOATS|HERE IS WHY",
                "cta_question": "Ever noticed ice cubes crack? Comment below!",
                "sources": ["USGS Water Science"],
                "art_files": [str(a1), str(a2)],
                "scenes": [
                    {"text": "Drop ice into cold water. It pops straight back up!", "img": "01"},
                    {"text": "Frozen molecules form an open lattice, locking extra space.", "img": "02"},
                ],
            },
            {
                "job_id": "batch-pets-01",
                "channel": "curionila-pets",
                "title": "¿Por qué tu gato amasa mantas?",
                "hook": "TU GATO AMASA|POR ESTA RAZÓN",
                "cta_question": "¿Tu gato amasa antes de dormir?",
                "sources": ["Cornell Feline Health"],
                "art_files": [str(a2), str(a1)],
                "scenes": [
                    {"text": "Mira sus patitas. Tu gato pisa suave tu cobija, antes de acostarse.", "img": "01"},
                    {"text": "Este instinto nace cuando son cachorros, buscando calor y calma.", "img": "02"},
                ],
            },
        ]
    }
    batch_file.write_text(json.dumps(batch_spec), "utf-8")

    res = _run_cli("produce-batch", str(batch_file), "--out-root", str(out_root), "--offline-tts")
    assert res.returncode == 0, f"STDOUT={res.stdout}\nSTDERR={res.stderr}"
    raw = res.stdout.strip()
    assert len(raw.encode("utf-8")) < 1500
    out = json.loads(raw)
    assert out["all_passed"] is True
    assert out["count"] == 2
    assert out["jobs"][0]["hook_baked"] is True
    assert out["jobs"][0]["file"] == "batch-voxel-01-hooked.mp4"
    assert (out_root / "batch-qa-sheet.jpg").exists()


def test_dub_localize_batch_policy_guards_and_unique_sha256(tmp_path: Path) -> None:
    a1 = tmp_path / "s1.png"
    a2 = tmp_path / "s2.png"
    _make_bright_art(a1, (55, 145, 200), (255, 210, 90))
    _make_bright_art(a2, (45, 110, 170), (110, 230, 210))

    src_root = tmp_path / "src_out"
    src_dir, src_meta = compile_compact_job(
        {
            "job_id": "src-en-01",
            "channel": "voxelwhy",
            "title": "Why can't you tickle yourself?",
            "hook": "CANNOT TICKLE|YOURSELF?",
            "cta_question": "Comment who tickles you worst!",
            "sources": ["Blakemore 1998"],
            "art_files": [str(a1), str(a2)],
            "scenes": [
                {"text": "Try tickling your palm right now. Nothing happens!", "img": "01"},
                {"text": "Your cerebellum cancels touch with a 200 ms model.", "img": "02", "callout": {"word": "200", "big": "200 ms", "small": "DELAY", "number": 200}},
            ],
        },
        src_root,
    )
    src_res = produce_one_job(src_dir, src_meta["hook"], fb_caption=src_meta["fb_caption"], offline_tts=True)
    assert src_res["passed"] is True
    src_sha = json.loads((src_dir / "qa-technical.json").read_text("utf-8"))["video_sha256"]

    # Same-language channel must be blocked by YouTube 2026 policy guard
    with pytest.raises(ValueError, match="same-language"):
        dub_localize_batch(
            src_dir,
            {
                "locales": [
                    {
                        "channel": "sticklogic-3d",
                        "title": "Duplicate English short",
                        "scenes": [{"text": "One."}, {"text": "Two."}],
                    }
                ]
            },
            tmp_path / "blocked",
            offline_tts=True,
        )

    # Distinct-language localization reuses art/ cleanly and emits distinct video_sha256
    dub_out = tmp_path / "dub_out"
    dub_res = dub_localize_batch(
        src_dir,
        {
            "locales": [
                {
                    "job_id": "dub-pt-01",
                    "channel": "curionila-brasil",
                    "title": "Por que você não sente cócegas em si mesmo?",
                    "hook": "CÓCEGAS EM SI?|POR QUÊ?",
                    "cta_question": "Quem te faz mais cócegas? Comenta!",
                    "scenes": [
                        {"text": "Tente fazer cócegas na sua palma agora mesmo! Nada acontece, certo?"},
                        {"text": "O cerebelo bloqueia o sinal, usando um atraso de 200 milissegundos.", "callout_word": "200", "callout_small": "ATRASO"},
                    ],
                }
            ]
        },
        dub_out,
        offline_tts=True,
    )
    assert dub_res["all_passed"] is True
    assert dub_res["unique_sha256_verified"] is True
    assert dub_res["jobs"][0]["video_sha256"] != src_sha
    assert (dub_out / "dub-pt-01" / "art" / "01.png").exists()
    assert (dub_out / "batch-qa-sheet.jpg").exists()
