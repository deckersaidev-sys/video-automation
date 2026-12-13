from __future__ import annotations

import json
import os
import subprocess
import sys
from dataclasses import replace
from pathlib import Path

import numpy as np
import soundfile as sf

from curionila_engine.audio_engine import synthesize_music_bed
from curionila_engine.camera_lighting import CameraRigCache, apply_atmosphere
from curionila_engine.channel_themes import CAPTION_STYLES, CHANNEL_THEMES, ChannelTheme, get_channel_theme
from curionila_engine.config_loader import load_channels
from curionila_engine.typography import CaptionPhrase, CaptionRenderer, WordTiming

STUDIO_DIR = Path(__file__).resolve().parents[1]


def _make_phrase() -> CaptionPhrase:
    words = [
        WordTiming(text="Your", start_s=0.0, end_s=0.25, is_keyword=False),
        WordTiming(text="brain", start_s=0.25, end_s=0.55, is_keyword=True),
        WordTiming(text="predicts", start_s=0.55, end_s=0.90, is_keyword=True),
        WordTiming(text="touch", start_s=0.90, end_s=1.20, is_keyword=False),
    ]
    return CaptionPhrase(start_s=0.0, end_s=1.20, words=words, full_phrase="Your brain predicts touch")


def test_all_12_channels_map_to_matching_theme() -> None:
    reg = load_channels()
    assert len(reg.channels) == 12
    for slug, ch in reg.channels.items():
        theme = get_channel_theme(ch)
        assert theme.archetype == ch.style_archetype, f"{slug}: archetype mismatch"
        assert theme.music_mood == ch.music_mood, f"{slug}: music_mood mismatch"
        assert theme.caption_style in CAPTION_STYLES
        assert theme.art_prompt_direction


def test_all_6_caption_styles_produce_distinct_pixels() -> None:
    phrase = _make_phrase()
    frames: dict[str, np.ndarray] = {}
    base_theme = get_channel_theme("cinematic-painterly")
    bg = np.full((1920, 1080, 3), 90, dtype=np.uint8)

    for style in CAPTION_STYLES:
        matching = next(
            (t for t in CHANNEL_THEMES.values() if t.caption_style == style),
            replace(base_theme, caption_style=style),
        )
        renderer = CaptionRenderer(1080, 1920, language="en-US", preset="voxel_block", theme=matching)
        panel = renderer.render_active_phrase(phrase, 0.35)
        assert np.asarray(panel)[..., 3].max() > 200
        frames[style] = renderer.overlay_phrase(bg.copy(), phrase, 0.35)

    styles = list(frames.keys())
    for i in range(len(styles)):
        for j in range(i + 1, len(styles)):
            a, b = frames[styles[i]], frames[styles[j]]
            diff = np.mean(np.abs(a.astype(np.float32) - b.astype(np.float32)))
            assert diff > 0.2, f"Caption styles {styles[i]} and {styles[j]} appear identical (diff={diff})"


def test_atmosphere_flags_and_grain_variance(tmp_path: Path) -> None:
    rig = CameraRigCache(tmp_path, 360, 640, lut_name="editorial_clean")
    flat = np.full((640, 360, 3), 128, dtype=np.uint8)

    # Toggle rays and particles cleanly without error
    no_fx = apply_atmosphere(
        flat.copy(),
        rig,
        t_s=1.2,
        dt=1.0 / 30.0,
        lut_name="editorial_clean",
        use_rays=False,
        use_particles=False,
        grain_boost=0.0,
        vignette_strength=0.0,
    )
    assert np.var(np.diff(no_fx.astype(np.float32), axis=1)) < 1e-3

    # Noir (grain_boost=2.2) should have measurably stronger high-freq grain than editorial (grain_boost=0.3)
    noir_theme = get_channel_theme("noir-documentary")
    editorial_theme = get_channel_theme("editorial-motion-docs")
    noir_out = apply_atmosphere(
        flat.copy(),
        rig,
        t_s=1.2,
        dt=1.0 / 30.0,
        lut_name="noir_slate",
        use_rays=noir_theme.use_rays,
        use_particles=noir_theme.use_particles,
        particle_count=noir_theme.particle_count,
        grain_boost=noir_theme.grain_boost,
        vignette_strength=noir_theme.vignette_strength,
    )
    ed_out = apply_atmosphere(
        flat.copy(),
        rig,
        t_s=1.2,
        dt=1.0 / 30.0,
        lut_name="editorial_clean",
        use_rays=editorial_theme.use_rays,
        use_particles=editorial_theme.use_particles,
        particle_count=editorial_theme.particle_count,
        grain_boost=editorial_theme.grain_boost,
        vignette_strength=editorial_theme.vignette_strength,
    )
    # Center crop avoids vignette curvature so variance captures grain
    noir_center = noir_out[220:420, 80:280].astype(np.float32)
    ed_center = ed_out[220:420, 80:280].astype(np.float32)
    noir_hf_var = float(np.var(np.diff(noir_center, axis=1)))
    ed_hf_var = float(np.var(np.diff(ed_center, axis=1)))
    assert noir_hf_var > ed_hf_var * 3.0, f"Expected noir grain variance >> editorial ({noir_hf_var} vs {ed_hf_var})"


def test_all_8_music_moods_non_silent_and_distinct(tmp_path: Path) -> None:
    moods = sorted({t.music_mood for t in CHANNEL_THEMES.values()})
    assert len(moods) == 8
    waves: dict[str, np.ndarray] = {}
    for mood in moods:
        wav_path = tmp_path / f"{mood}.wav"
        synthesize_music_bed(mood, 2.5, wav_path)
        data, sr = sf.read(wav_path)
        assert sr == 48000
        assert data.ndim == 2 and data.shape[1] == 2
        rms = float(np.sqrt(np.mean(data**2)))
        assert rms > 1e-3, f"Mood {mood} is too quiet/silent (rms={rms})"
        waves[mood] = data

    for i in range(len(moods)):
        for j in range(i + 1, len(moods)):
            a, b = waves[moods[i]], waves[moods[j]]
            diff = float(np.mean(np.abs(a - b)))
            assert diff > 1e-4, f"Music moods {moods[i]} and {moods[j]} appear identical"


def test_next_brief_includes_theme_fields_under_2kb() -> None:
    reg = load_channels()
    env = dict(os.environ)
    env["PYTHONPATH"] = str(STUDIO_DIR)
    for slug in reg.channels:
        res = subprocess.run(
            [sys.executable, "-m", "curionila_engine.cli", "next-brief", slug],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
            check=False,
        )
        assert res.returncode == 0, f"{slug}: {res.stderr}"
        raw = res.stdout.strip()
        assert len(raw.encode("utf-8")) < 2000, f"{slug} brief exceeded 2000 bytes ({len(raw)})"
        data = json.loads(raw)
        assert data["caption_style"] in CAPTION_STYLES
        assert isinstance(data["beat_interval_s"], (int, float))
        assert isinstance(data["art_direction"], str) and len(data["art_direction"]) > 10


def test_scaled_handheld_amplitude_within_safe_bounds() -> None:
    for archetype, theme in CHANNEL_THEMES.items():
        scaled = 0.004 * theme.handheld_amp
        assert 0.0 < scaled < 0.01, f"{archetype} scaled handheld_amp out of bounds: {scaled}"
