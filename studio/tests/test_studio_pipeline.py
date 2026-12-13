from __future__ import annotations

import asyncio
import json
from pathlib import Path

import numpy as np
import pytest
from PIL import Image, ImageDraw

from curionila_engine.bridge_longform import generate_companion_shorts
from curionila_engine.config_loader import load_channels, load_experiments, load_policy
from curionila_engine.covers import bake_hook_intro, generate_longform_ab_thumbnails, generate_short_cover
from curionila_engine.fonts import assert_raqm_support, load_font
from curionila_engine.polls_pack import generate_poll_pack
from curionila_engine.qa_gate import lint_metadata, run_qa_gate
from curionila_engine.renderer import SceneSpec, VideoJobSpec, render_video_job


def _make_bright_art(art_dir: Path, names: list[str], width: int, height: int) -> None:
    art_dir.mkdir(parents=True, exist_ok=True)
    palettes = [
        ((38, 124, 178), (242, 186, 62)),
        ((46, 152, 108), (255, 118, 84)),
        ((122, 68, 168), (255, 214, 90)),
    ]
    for idx, name in enumerate(names):
        bg, fg = palettes[idx % len(palettes)]
        im = Image.new("RGB", (width, height), bg)
        d = ImageDraw.Draw(im)
        # Bright textured shapes so frame-0 luma > 28 and camera motion is clear
        d.ellipse((width // 5, height // 5, width * 4 // 5, height * 3 // 5), fill=fg)
        d.rectangle((width // 6, height * 3 // 5, width * 5 // 6, height * 4 // 5), fill=(245, 240, 225))
        im.save(art_dir / f"{name}.png")


def test_configs_valid_and_complete():
    reg = load_channels()
    assert len(reg.channels) == 12
    assert "maestro-nilo" in reg.channels
    assert "curionila-hindi" in reg.channels
    assert "curionila-casos" in reg.channels
    assert reg.channels["curionila-pets"].max_per_day == 2
    assert 3 in reg.channels["curionila-brasil"].avoid_utc_hours
    assert 4 in reg.channels["curionila-brasil"].avoid_utc_hours
    assert 5 in reg.channels["curionila-brasil"].avoid_utc_hours
    assert len(reg.shared_hubs) == 4
    pol = load_policy()
    assert pol["approval_ramp"]["default_human_verify_first_n"] == 3
    exps = load_experiments()
    ids = [e["id"] for e in exps["active"]] + [b["id"] for b in exps["backlog"]]
    assert len(ids) == len(set(ids)), "Duplicate experiment ID found"


def test_indic_devanagari_and_malayalam_shaping():
    assert assert_raqm_support()
    for lang, sample in [
        ("hi", "क्या आप जानते हैं? चींटियाँ अपने वज़न से पचास गुना भारी चीज़ उठा सकती हैं।"),
        ("ml", "നിങ്ങൾക്കറിയാമോ? ഉറുമ്പുകൾക്ക് സ്വന്തം ഭാരത്തിന്റെ അമ്പത് മടങ്ങ് ഉയർത്താൻ കഴിയും."),
    ]:
        f = load_font(56, language=lang)
        im = Image.new("RGB", (1080, 260), (18, 22, 32))
        d = ImageDraw.Draw(im)
        d.text((540, 130), sample, font=f, fill=(255, 255, 255), anchor="mm")
        arr = np.asarray(im)
        assert arr.std() > 5.0, f"Indic render produced blank image for {lang}"


def test_short_9x16_render_cover_hook_bake_and_qa(tmp_path: Path):
    job_dir = tmp_path / "short-job"
    _make_bright_art(job_dir / "art", ["01", "02"], 1080, 1920)
    spec = VideoJobSpec(
        job_id="test-ant-strength-es",
        channel_slug="curionila-pets",
        format="short",
        language="es",
        title="¿Cuántas hormigas levantan un coche?",
        hook_banner="¿PUEDEN CON UN COCHE?",
        hook_preset="question_banner",
        out_filename="raw.mp4",
        keywords=["hormigas", "coche", "cincuenta"],
        scenes=[
            SceneSpec(
                narration="¡Mira esto! Una sola hormiga, pequeña pero brutal, levanta cincuenta veces su peso.",
                image_key="01",
                heading="Fuerza increíble",
                transition="crossfade",
                callout={"trigger_word": "cincuenta", "big": "50x", "small": "SU PESO", "number": 50, "compare": ["Hormiga", 50, "Humano", 1]},
            ),
            SceneSpec(
                narration="En grupo, mueven presas gigantes sin cansarse. ¿Tú qué animal crees más fuerte? Sígueme.",
                image_key="02",
                heading="Trabajo en equipo",
                transition="whip_pan",
                lut="payoff_gold",
            ),
        ],
    )
    report = asyncio.run(render_video_job(job_dir, spec, offline_tts=True, fps=24, encode_preset="veryfast"))
    raw_mp4 = job_dir / report["file"]
    assert raw_mp4.exists()
    assert report["aspect_ratio"] == "1080x1920"

    cover = generate_short_cover(job_dir, raw_mp4, "¿LEVANTAN UN COCHE?|50X SU PESO", language="es", t_s=1.2)
    assert cover.exists()
    assert (job_dir / "publishing" / "thumb-check.jpg").exists()

    final_mp4 = job_dir / "final.mp4"
    bake_hook_intro(raw_mp4, cover, final_mp4, secs=0.7)
    assert final_mp4.exists()

    qa = run_qa_gate(job_dir, video_path=final_mp4, fb_caption="¿Sabías cuánta fuerza tiene una hormiga? Comenta abajo.")
    assert qa["passed"], f"QA failures: {qa['failures']}"
    assert qa["frame0_mean_luma"] >= 28.0
    assert -16.5 <= qa["integrated_lufs"] <= -12.5
    assert qa["pauses"] >= 3
    for sheet_name in ("scene-review.jpg", "caption-review.jpg", "timing-review.jpg", "safezone-check.jpg"):
        assert (job_dir / sheet_name).exists()


def test_longform_16x9_chapters_ab_thumbs_and_bridge(tmp_path: Path):
    job_dir = tmp_path / "long-job"
    _make_bright_art(job_dir / "art", ["01", "02"], 1920, 1080)
    spec = VideoJobSpec(
        job_id="test-undersea-cables-en",
        channel_slug="briefframe-docs",
        format="long",
        language="en",
        title="How do undersea cables survive the deep ocean?",
        hook_banner="99% OF INTERNET DATA",
        hook_preset="mystery_meter",
        out_filename="longform.mp4",
        keywords=["cables", "ocean", "internet"],
        scenes=[
            SceneSpec(
                narration="Right now, nearly all global internet traffic travels under the ocean. Wait, how do fragile glass fibers survive down there?",
                image_key="01",
                chapter_title="The Hidden Ocean Network",
                transition="crossfade",
                callout={"trigger_word": "global", "big": "99%", "small": "SUBSEA TRAFFIC", "number": 99},
            ),
            SceneSpec(
                narration="Armored copper and steel layers protect hair-thin glass strands from crushing pressure. Which part surprised you most?",
                image_key="02",
                chapter_title="Armored Steel Layers",
                transition="light_leak",
            ),
        ],
    )
    report = asyncio.run(render_video_job(job_dir, spec, offline_tts=True, fps=24, encode_preset="veryfast"))
    assert report["format"] == "long"
    assert report["aspect_ratio"] == "1920x1080"
    assert (job_dir / "chapters.txt").exists()
    chapters_content = (job_dir / "chapters.txt").read_text("utf-8")
    assert "00:00 The Hidden Ocean Network" in chapters_content

    thumbs = generate_longform_ab_thumbnails(
        job_dir,
        job_dir / report["file"],
        "99% UNDERWATER|HOW IT SURVIVES",
        "THE HIDDEN INTERNET|BELOW THE SEA",
        language="en",
    )
    assert thumbs["thumb_a"].exists()
    assert thumbs["thumb_b"].exists()
    assert thumbs["check_sheet"].exists()

    qa = run_qa_gate(job_dir)
    assert qa["passed"], f"Long-form QA failed: {qa['failures']}"

    bridge_specs = generate_companion_shorts(job_dir, tmp_path / "bridge-shorts", count=2)
    assert len(bridge_specs) == 2
    first_short = json.loads(bridge_specs[0].read_text("utf-8"))
    assert first_short["format"] == "short"
    assert first_short["parent_longform_job_id"] == "test-undersea-cables-en"


def test_poll_pack_and_policy_lint(tmp_path: Path):
    pack = generate_poll_pack(
        tmp_path / "poll1",
        channel_slug="curionila-main",
        question="¿Qué superpoder animal quieres ver mañana?",
        options=[
            {"label": "Camarón mantis", "subtitle": "Golpe supersónico"},
            {"label": "Medusa inmortal", "subtitle": "Reinicia su edad"},
            {"label": "Hormiga bala", "subtitle": "Fuerza extrema"},
            {"label": "Pulpo mimo", "subtitle": "Maestro del disfraz"},
        ],
    )
    for fname in pack["card_images"]:
        assert (tmp_path / "poll1" / fname).exists()
    assert (tmp_path / "poll1" / pack["social_visual_card"]).exists()
    assert "option_d" in pack["threads_api_payload"]["poll_attachment"]

    errs = lint_metadata("Amazing facts | Series #1", fb_caption="Check https://example.com and maths_check.py")
    assert len(errs) == 3
