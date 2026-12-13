from __future__ import annotations

import asyncio
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

from curionila_engine.audio_engine import generate_scene_audio, probe_duration, synthesize_music_bed, synthesize_sfx
from curionila_engine.camera_lighting import CameraRigCache, ShotBeat, ShotSpec, apply_transition
from curionila_engine.covers import generate_hook_title_rgba
from curionila_engine.motion_gfx import CalloutSpec, render_hook_overlay, render_progress_bar
from curionila_engine.renderer import VideoJobSpec, _draw_number_callout
from curionila_engine.typography import CAPTION_STOPWORDS, CaptionRenderer, build_caption_phrases


def test_caption_stopwords_block_fillers_and_position_below_subject() -> None:
    text = "Try tickling the palm and cerebellum for more raw 200 signals."
    words = text.split()
    bounds = [
        {"offset": int((0.1 + i * 0.25) * 1e7), "duration": int(0.20 * 1e7), "text": w.strip(".,")}
        for i, w in enumerate(words)
    ]
    kw = {"the", "and", "for", "more", "your", "tickling", "cerebellum", "raw", "200"}
    phrases = build_caption_phrases(bounds, text, 0.0, keywords=kw)
    kw_by_word = {wt.text.lower().strip(".,"): wt.is_keyword for ph in phrases for wt in ph.words}

    for filler in ("the", "and", "for", "more"):
        assert filler in CAPTION_STOPWORDS
        assert kw_by_word[filler] is False

    for target in ("tickling", "cerebellum", "raw", "200"):
        assert kw_by_word[target] is True

    cr = CaptionRenderer(1080, 1920, language="en-US", preset="voxel_block")
    assert 1360 <= cr.center_y <= 1410

    frame = np.zeros((1920, 1080, 3), dtype=np.uint8)
    out = cr.overlay_phrase(frame, phrases[0], phrases[0].start_s + 0.12)
    ys, _ = np.nonzero(out.sum(axis=2) > 0)
    assert len(ys) > 0
    assert int(ys.min()) >= 1290
    assert int(ys.max()) <= 1455


def test_top_sky_hook_title_leaves_center_subject_uncovered(tmp_path: Path) -> None:
    out_png = generate_hook_title_rgba(
        tmp_path,
        "WHY CAN'T YOU|TICKLE YOURSELF?",
        language="en-US",
        preset="voxel_block",
        accent="#5CE0F6",
    )
    assert out_png.exists()
    with Image.open(out_png) as im:
        assert im.size == (1080, 1920)
        arr = np.asarray(im.convert("RGBA"))
    assert int(arr[180:460, :, 3].max()) > 200
    assert int(arr[550:1300, :, 3].max()) == 0


def test_full_progress_bar_and_mystery_meter_removal() -> None:
    assert render_hook_overlay(1080, 1920, 0.8, "mystery_meter", "HOOK") is None

    widths: list[int] = []
    for p in (0.05, 0.50, 0.95):
        rgba = render_progress_bar(1080, 1920, p)
        assert rgba.shape == (1920, 1080, 4)
        # Count pixels brighter than track background in accent fill bar (y=164..176)
        band = rgba[164:176, :, :]
        active_xs = np.nonzero(band[..., 0] > 180)[1]
        assert len(active_xs) > 0
        widths.append(int(active_xs.max() - active_xs.min()))
    assert widths[0] < widths[1] < widths[2]


def test_camera_beat_punch_ins_and_hard_cut(tmp_path: Path) -> None:
    art_dir = tmp_path / "art"
    art_dir.mkdir(parents=True)
    im = Image.new("RGB", (540, 960), (40, 90, 140))
    d = ImageDraw.Draw(im)
    d.rectangle((140, 260, 400, 700), fill=(240, 190, 70))
    im.save(art_dir / "01.png")

    rig = CameraRigCache(art_dir, 540, 960)
    shot = ShotSpec(
        image_key="01",
        start_s=0.0,
        end_s=5.0,
        z0=1.06,
        z1=1.08,
        c0=(0.5, 0.52),
        c1=(0.5, 0.52),
        transition="hard_cut",
        beats=[ShotBeat(at_s=2.0, zoom_delta=0.18, cy_offset=-0.03, angle_deg=0.9)],
    )
    f_before = rig.sample_camera(shot, 1.95)
    f_after = rig.sample_camera(shot, 2.05)
    mean_diff = float(np.abs(f_before.astype(np.float32) - f_after.astype(np.float32)).mean())
    assert mean_diff > 4.0

    img_a = np.full((64, 64, 3), 10, dtype=np.uint8)
    img_b = np.full((64, 64, 3), 220, dtype=np.uint8)
    assert np.array_equal(apply_transition(img_a, img_b, 0.10, "hard_cut"), img_b)
    assert np.array_equal(apply_transition(img_a, img_b, 0.90, "zoom_punch_cut"), img_b)


def test_default_disclosure_empty_and_callout_renders_above_subject() -> None:
    spec = VideoJobSpec(job_id="j1", channel_slug="voxelwhy")
    assert spec.disclosure_label == ""
    assert spec.progress_bar == "full"

    co = CalloutSpec(
        scene=4,
        trigger_word="200",
        big_text="200 ms",
        small_text="ROBOT DELAY",
        target_number=200,
        start_s=1.0,
        end_s=3.5,
    )
    frame = np.zeros((1920, 1080, 3), dtype=np.uint8)
    out = _draw_number_callout(frame, co, 1.25, "en-US", "voxel_block", "latin", (92, 224, 246))
    ys, _ = np.nonzero(out.sum(axis=2) > 0)
    assert len(ys) > 0
    assert int(ys.min()) >= 215
    assert int(ys.max()) <= 505


def test_audio_reveal_sfx_music_drops_and_tts_cache_invalidation(tmp_path: Path) -> None:
    reveal_wav = tmp_path / "reveal.wav"
    synthesize_sfx("reveal_hit", reveal_wav)
    assert reveal_wav.exists() and probe_duration(reveal_wav) > 0.3

    bed_wav = tmp_path / "bed.wav"
    synthesize_music_bed("curiosity_pulse", 3.0, bed_wav, music_drops=[(1.0, 1.6)])
    import soundfile as sf

    data, sr = sf.read(bed_wav)
    rms_normal = float(np.sqrt(np.mean(data[int(0.4 * sr) : int(0.8 * sr)] ** 2)))
    rms_drop = float(np.sqrt(np.mean(data[int(1.15 * sr) : int(1.45 * sr)] ** 2)))
    assert rms_drop < rms_normal * 0.25

    mp3 = tmp_path / "01.mp3"
    js = tmp_path / "01.json"
    _, b1 = asyncio.run(generate_scene_audio("First script version.", "en-US-ChristopherNeural", mp3, js, offline_tts=True))
    assert any("First" in x["text"] for x in b1)

    _, b2 = asyncio.run(
        generate_scene_audio(
            "Updated cerebellum explanation.", "en-US-ChristopherNeural", mp3, js, offline_tts=True, reuse_existing=True
        )
    )
    assert any("Updated" in x["text"] for x in b2)
    assert not any("First" in x["text"] for x in b2)
    assert json.loads(js.with_suffix(".meta.json").read_text("utf-8"))["text"] == "Updated cerebellum explanation."
