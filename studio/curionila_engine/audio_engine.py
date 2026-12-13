from __future__ import annotations

import asyncio
import json
import math
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable

import edge_tts
import numpy as np
import soundfile as sf
from scipy import signal

SAMPLE_RATE = 48000


@dataclass
class SfxEvent:
    kind: str  # hook_impact | whoosh | riser | pop | tick | chime | reveal_hit | cut_tick
    at_s: float
    gain: float = 0.45


def probe_duration(path: Path) -> float:
    out = subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(path),
        ],
        text=True,
    )
    return float(out.strip())


def _split_words_preserve(text: str) -> list[str]:
    return [m.group(0) for m in re.finditer(r"[^\s]+", text)]


def _synthesize_offline_speech(text: str, out_mp3: Path) -> list[dict]:
    """Deterministic offline speech-cadence WAV->MP3 for automated tests without internet."""
    tokens = _split_words_preserve(text)
    if not tokens:
        tokens = ["test"]

    sr = 24000
    segments: list[np.ndarray] = []
    boundaries: list[dict] = []
    cur_t = 0.08  # initial slight breath

    segments.append(np.zeros(int(cur_t * sr), dtype=np.float32))
    rng = np.random.default_rng(abs(hash(text)) % (2**32))

    for idx, tok in enumerate(tokens):
        clean = re.sub(r"[^\w]", "", tok, flags=re.UNICODE)
        syllables = max(1, min(6, math.ceil(max(1, len(clean)) / 3)))
        dur = 0.14 + 0.08 * syllables
        n_samp = int(dur * sr)
        t = np.linspace(0, dur, n_samp, endpoint=False)
        # Rich formant-like harmonic speech tone
        f0 = 135.0 + 18.0 * math.sin(idx * 0.7) - 12.0 * (t / dur)
        phase = 2 * np.pi * np.cumsum(f0) / sr
        wave = (
            0.45 * np.sin(phase)
            + 0.28 * np.sin(2.0 * phase)
            + 0.15 * np.sin(3.0 * phase)
            + 0.04 * rng.standard_normal(n_samp)
        )
        # Syllable modulation
        mod = 0.55 + 0.45 * np.abs(np.sin(np.pi * syllables * t / dur))
        env = np.minimum(1.0, t / 0.015) * np.minimum(1.0, (dur - t) / 0.025)
        word_wav = (wave * mod * env * 0.35).astype(np.float32)

        boundaries.append(
            {
                "offset": int(cur_t * 1e7),
                "duration": int(dur * 1e7),
                "text": tok,
                "start_s": round(cur_t, 4),
                "end_s": round(cur_t + dur, 4),
            }
        )
        segments.append(word_wav)
        cur_t += dur

        # Natural punctuation pauses (must trigger ffmpeg silencedetect in QA)
        if re.search(r"[.?!]$", tok):
            pause = 0.28
        elif re.search(r"[,;:]$", tok):
            pause = 0.22
        else:
            pause = 0.05
        segments.append(np.zeros(int(pause * sr), dtype=np.float32))
        cur_t += pause

    audio = np.concatenate(segments)
    tmp_wav = out_mp3.with_suffix(".tmp.wav")
    sf.write(tmp_wav, audio, sr)
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-i", str(tmp_wav), "-b:a", "128k", str(out_mp3)],
        check=True,
    )
    tmp_wav.unlink(missing_ok=True)
    return boundaries


async def _edge_tts_scene(text: str, voice: str, out_mp3: Path) -> list[dict]:
    comm = edge_tts.Communicate(text, voice, boundary="WordBoundary")
    boundaries: list[dict] = []
    with out_mp3.open("wb") as f:
        async for chunk in comm.stream():
            if chunk["type"] == "audio":
                f.write(chunk["data"])
            elif chunk["type"] == "WordBoundary":
                start_s = chunk["offset"] / 1e7
                dur_s = chunk["duration"] / 1e7
                boundaries.append(
                    {
                        "offset": chunk["offset"],
                        "duration": chunk["duration"],
                        "text": chunk["text"],
                        "start_s": round(start_s, 4),
                        "end_s": round(start_s + dur_s, 4),
                    }
                )
    return boundaries


async def generate_scene_audio(
    text: str,
    voice: str,
    out_mp3: Path,
    out_json: Path,
    offline_tts: bool = False,
    reuse_existing: bool = True,
) -> tuple[Path, list[dict]]:
    out_mp3.parent.mkdir(parents=True, exist_ok=True)
    meta_path = out_json.with_suffix(".meta.json")
    expected_meta = {"voice": voice, "text": text, "offline": bool(offline_tts)}
    if (
        reuse_existing
        and out_mp3.exists()
        and out_json.exists()
        and meta_path.exists()
        and out_mp3.stat().st_size > 200
    ):
        try:
            if json.loads(meta_path.read_text("utf-8")) == expected_meta:
                return out_mp3, json.loads(out_json.read_text("utf-8"))
        except Exception:
            pass

    if offline_tts:
        boundaries = _synthesize_offline_speech(text, out_mp3)
    else:
        boundaries = await _edge_tts_scene(text, voice, out_mp3)
        if not boundaries and out_mp3.exists() and out_mp3.stat().st_size > 200:
            dur = max(0.35, probe_duration(out_mp3))
            tokens = _split_words_preserve(text) or [text.strip() or "audio"]
            start_pad = min(0.06, dur * 0.1)
            usable = max(0.24, dur - start_pad * 2)
            weights = [max(1, len(tok)) for tok in tokens]
            total_w = max(1, sum(weights))
            t_cur = start_pad
            boundaries = []
            for tok, wgt in zip(tokens, weights):
                seg = usable * (wgt / total_w)
                boundaries.append(
                    {
                        "offset": int(round(t_cur * 1e7)),
                        "duration": int(round(max(0.08, seg) * 1e7)),
                        "text": tok,
                        "start_s": round(t_cur, 4),
                        "end_s": round(t_cur + seg, 4),
                    }
                )
                t_cur += seg

    out_json.write_text(json.dumps(boundaries, ensure_ascii=False, indent=2), "utf-8")
    meta_path.write_text(json.dumps(expected_meta, ensure_ascii=False, indent=2), "utf-8")
    return out_mp3, boundaries


def synthesize_sfx(kind: str, out_wav: Path, sr: int = SAMPLE_RATE) -> Path:
    """Procedural CC0 sound effects (hook_impact, whoosh, riser, pop, tick, chime, reveal_hit, cut_tick)."""
    out_wav.parent.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(42)

    if kind == "hook_impact":
        dur = 0.55
        t = np.linspace(0, dur, int(dur * sr), endpoint=False)
        freq = 95.0 * np.exp(-t * 6.0) + 38.0
        sub = np.sin(2 * np.pi * np.cumsum(freq) / sr) * np.exp(-t * 5.2)
        noise = rng.standard_normal(len(t))
        b, a = signal.butter(2, [300 / (sr / 2), 2400 / (sr / 2)], btype="band")
        air = signal.lfilter(b, a, noise) * np.exp(-t * 14.0) * 0.25
        mono = (0.75 * sub + air) * 0.7
    elif kind == "whoosh":
        dur = 0.42
        t = np.linspace(0, dur, int(dur * sr), endpoint=False)
        noise = rng.standard_normal(len(t))
        # Swept bandpass illusion by combining low & mid bands across time envelope
        b1, a1 = signal.butter(2, [250 / (sr / 2), 1400 / (sr / 2)], btype="band")
        b2, a2 = signal.butter(2, [900 / (sr / 2), 3600 / (sr / 2)], btype="band")
        env1 = np.sin(np.pi * np.clip(t / dur, 0, 1)) ** 1.4
        env2 = np.sin(np.pi * np.clip((t - 0.06) / (dur - 0.06), 0, 1)) ** 1.8
        mono = (signal.lfilter(b1, a1, noise) * env1 * 0.45 + signal.lfilter(b2, a2, noise) * env2 * 0.3) * 0.55
    elif kind == "riser":
        dur = 1.15
        t = np.linspace(0, dur, int(dur * sr), endpoint=False)
        freq = 160.0 * (2.6 ** (t / dur))
        tone = np.sin(2 * np.pi * np.cumsum(freq) / sr) * 0.3
        noise = rng.standard_normal(len(t))
        b, a = signal.butter(2, [600 / (sr / 2), 4500 / (sr / 2)], btype="band")
        shimmer = signal.lfilter(b, a, noise) * 0.25
        env = (t / dur) ** 2.1 * np.minimum(1.0, (dur - t) / 0.04)
        mono = (tone + shimmer) * env * 0.65
    elif kind == "pop":
        dur = 0.14
        t = np.linspace(0, dur, int(dur * sr), endpoint=False)
        freq = 540.0 * np.exp(-t * 28.0) + 180.0
        mono = np.sin(2 * np.pi * np.cumsum(freq) / sr) * np.exp(-t * 26.0) * 0.65
    elif kind == "tick":
        dur = 0.07
        t = np.linspace(0, dur, int(dur * sr), endpoint=False)
        mono = (np.sin(2 * np.pi * 1650 * t) * 0.5 + np.sin(2 * np.pi * 3100 * t) * 0.25) * np.exp(-t * 55.0) * 0.55
    elif kind == "cut_tick":
        dur = 0.055
        t = np.linspace(0, dur, int(dur * sr), endpoint=False)
        noise = rng.standard_normal(len(t))
        b, a = signal.butter(2, [1400 / (sr / 2), 4800 / (sr / 2)], btype="band")
        clk = signal.lfilter(b, a, noise) * np.exp(-t * 75.0) * 0.45
        tone = np.sin(2 * np.pi * 1250.0 * t) * np.exp(-t * 68.0) * 0.35
        mono = (clk + tone) * 0.50
    elif kind == "reveal_hit":
        dur = 0.42
        t = np.linspace(0, dur, int(dur * sr), endpoint=False)
        freq = 115.0 * np.exp(-t * 14.0) + 46.0
        sub = np.sin(2 * np.pi * np.cumsum(freq) / sr) * np.exp(-t * 9.0) * 0.55
        pop_f = 620.0 * np.exp(-t * 32.0) + 190.0
        snap = np.sin(2 * np.pi * np.cumsum(pop_f) / sr) * np.exp(-t * 24.0) * 0.45
        bell = (
            0.38 * np.sin(2 * np.pi * 880.0 * t) * np.exp(-t * 6.5)
            + 0.28 * np.sin(2 * np.pi * 1318.51 * t) * np.exp(-t * 7.5)
            + 0.18 * np.sin(2 * np.pi * 1760.0 * t) * np.exp(-t * 9.0)
        )
        mono = (sub + snap + bell) * 0.78
    else:  # chime
        dur = 0.9
        t = np.linspace(0, dur, int(dur * sr), endpoint=False)
        freqs = (523.25, 659.25, 783.99, 1046.5)  # C5 major warm triad
        mono = sum(np.sin(2 * np.pi * f * t) * np.exp(-t * (2.8 + i * 0.4)) for i, f in enumerate(freqs)) * 0.22

    # Gentle stereo width
    stereo = np.stack([mono, np.roll(mono, int(0.002 * sr)) * 0.95], axis=1).astype(np.float32)
    sf.write(out_wav, stereo, sr)
    return out_wav


def synthesize_music_bed(
    mood: str,
    duration_s: float,
    out_wav: Path,
    sr: int = SAMPLE_RATE,
    music_drops: Iterable[tuple[float, float]] = (),
) -> Path:
    """Procedural copyright-free ambient music bed matched to channel mood with breath gaps."""
    out_wav.parent.mkdir(parents=True, exist_ok=True)
    n = max(sr, int(math.ceil(duration_s * sr)))
    t = np.linspace(0, n / sr, n, endpoint=False)

    moods = {
        "curiosity_pulse": {
            "chords": [(220.0, 261.63, 329.63), (174.61, 220.0, 261.63), (196.0, 246.94, 293.66), (164.81, 196.0, 246.94)],
            "pulse_hz": 2.0,
            "warmth": 0.65,
        },
        "pets_playful": {
            "chords": [(261.63, 329.63, 392.0), (293.66, 349.23, 440.0), (329.63, 392.0, 493.88), (261.63, 329.63, 392.0)],
            "pulse_hz": 2.4,
            "warmth": 0.75,
        },
        "noir_casos": {
            "chords": [(146.83, 174.61, 220.0), (138.59, 164.81, 207.65), (130.81, 155.56, 196.0), (110.0, 146.83, 174.61)],
            "pulse_hz": 1.25,
            "warmth": 0.45,
        },
        "editorial_doc": {
            "chords": [(196.0, 246.94, 293.66), (220.0, 261.63, 329.63), (174.61, 220.0, 261.63), (196.0, 246.94, 293.66)],
            "pulse_hz": 1.5,
            "warmth": 0.6,
        },
        "calm_nilo": {
            "chords": [(174.61, 220.0, 261.63), (164.81, 196.0, 246.94), (146.83, 174.61, 220.0), (130.81, 164.81, 196.0)],
            "pulse_hz": 1.0,
            "warmth": 0.55,
        },
        "tropical_pulse": {
            "chords": [(293.66, 369.99, 440.0), (246.94, 293.66, 369.99), (329.63, 415.30, 493.88), (220.0, 277.18, 329.63)],
            "pulse_hz": 2.8,
            "warmth": 0.72,
            "syncopate": True,
            "shaker": 0.10,
            "lowpass": 2600,
        },
        "comic_bounce": {
            "chords": [(261.63, 329.63, 392.0), (220.0, 261.63, 329.63), (174.61, 220.0, 261.63), (196.0, 246.94, 293.66)],
            "pulse_hz": 3.0,
            "warmth": 0.70,
            "decay": 14.0,
            "bass_octave": True,
            "lowpass": 2200,
        },
        "warm_folk": {
            "chords": [(220.0, 277.18, 329.63), (196.0, 246.94, 293.66), (220.0, 277.18, 329.63), (246.94, 311.13, 369.99)],
            "pulse_hz": 2.0,
            "warmth": 0.68,
            "drone_hz": 110.0,
            "lowpass": 2000,
        },
    }
    cfg = moods.get(mood, moods["curiosity_pulse"])
    chords = cfg["chords"]
    bar_len = 2.0

    pad_l = np.zeros(n, dtype=np.float64)
    pad_r = np.zeros(n, dtype=np.float64)

    bar_idx = ((t // bar_len).astype(int)) % len(chords)
    bar_pos = (t % bar_len) / bar_len
    bar_env = np.sin(np.pi * bar_pos) ** 0.45

    for idx, chord in enumerate(chords):
        mask = bar_idx == idx
        if not np.any(mask):
            continue
        tm = t[mask]
        c_wave_l = sum(np.sin(2 * np.pi * f * tm) for f in chord) / len(chord)
        c_wave_r = sum(np.sin(2 * np.pi * (f * 1.003) * tm + 0.4) for f in chord) / len(chord)
        pad_l[mask] = c_wave_l * bar_env[mask]
        pad_r[mask] = c_wave_r * bar_env[mask]

    # Subtle rhythmic marimba-like pulse
    pulse_hz = cfg["pulse_hz"]
    beat_t = t * pulse_hz
    if cfg.get("syncopate"):
        # Push every other beat late by a 16th for a tropical lilt
        beat_t = beat_t - 0.25 * ((beat_t.astype(int) % 2) == 1)
    beat_phase = beat_t % 1.0
    beat_env = np.exp(-beat_phase * float(cfg.get("decay", 7.0)))
    beat_freq = np.where(beat_t.astype(int) % 2 == 0, chords[0][0] * 0.5, chords[0][1] * 0.5)
    if cfg.get("bass_octave"):
        beat_freq = np.where(beat_t.astype(int) % 2 == 0, chords[0][0] * 0.25, chords[0][2] * 0.5)
    pulse = np.sin(2 * np.pi * beat_freq * t) * beat_env * 0.35

    texture = np.zeros(n, dtype=np.float64)
    if cfg.get("shaker"):
        rng = np.random.default_rng(7)
        shaker_env = np.exp(-((t * pulse_hz * 2) % 1.0) * 22.0)
        hb, ha = signal.butter(2, 5000 / (sr / 2), btype="high")
        texture += signal.lfilter(hb, ha, rng.standard_normal(n)) * shaker_env * float(cfg["shaker"])
    if cfg.get("drone_hz"):
        f0 = float(cfg["drone_hz"])
        drone = sum(np.sin(2 * np.pi * f * t) * a for f, a in ((f0, 0.5), (f0 * 1.5, 0.3), (f0 * 2, 0.25)))
        texture += drone * (0.75 + 0.25 * np.sin(2 * np.pi * 0.18 * t)) * 0.35

    # Warm lowpass
    lp = float(cfg.get("lowpass", 1600))
    b, a = signal.butter(2, lp / (sr / 2), btype="low")
    left = signal.lfilter(b, a, pad_l * 0.5 + pulse) + texture
    right = signal.lfilter(b, a, pad_r * 0.5 + pulse * 0.92) + texture * 0.95

    # Smooth breath drops before key reveals / ending
    drop_env = np.ones(n, dtype=np.float64)
    ramp = 0.07
    for d0, d1 in music_drops:
        if d1 <= d0:
            continue
        in_win = (t >= d0) & (t <= d1)
        if not np.any(in_win):
            continue
        tw = t[in_win]
        ramp_in = np.minimum(1.0, (tw - d0) / ramp)
        ramp_out = np.minimum(1.0, (d1 - tw) / ramp)
        depth = 0.5 * (1.0 - np.cos(np.pi * np.minimum(ramp_in, ramp_out)))
        att = 1.0 - (1.0 - 0.06) * depth
        drop_env[in_win] = np.minimum(drop_env[in_win], att)

    # Fade in/out
    fade_in = np.minimum(1.0, t / 0.35)
    fade_out = np.minimum(1.0, np.maximum(0.0, (duration_s - t) / 0.6))
    gain = 0.22 * cfg["warmth"] * fade_in * fade_out * drop_env
    stereo = np.stack([left * gain, right * gain], axis=1).astype(np.float32)
    sf.write(out_wav, stereo, sr)
    return out_wav


def master_audio_mix(
    scenes_audio: list[dict],
    sfx_events: Iterable[SfxEvent],
    music_mood: str,
    total_duration_s: float,
    out_audio_path: Path,
    work_dir: Path,
    music_drops: Iterable[tuple[float, float]] = (),
) -> Path:
    """
    Combines scene voice clips with broadcast EQ/compression, music bed with
    deep sidechain ducking and breath gaps, timestamped SFX cues, and two-pass EBU R128 loudnorm (-14 LUFS).
    """
    work_dir.mkdir(parents=True, exist_ok=True)
    out_audio_path.parent.mkdir(parents=True, exist_ok=True)

    # 1. Build clean voice bus aligned to scene durations
    voice_bus = work_dir / "voice_bus.wav"
    args: list[str] = []
    flt_parts: list[str] = []
    for k, sc in enumerate(scenes_audio):
        args.extend(["-i", str(sc["audio"])])
        dur = float(sc["duration"])
        flt_parts.append(f"[{k}:a]aresample={SAMPLE_RATE},aformat=channel_layouts=stereo,apad=whole_dur={dur:.4f}[a{k}];")

    concat_in = "".join(f"[a{k}]" for k in range(len(scenes_audio)))
    voice_chain = (
        f"{concat_in}concat=n={len(scenes_audio)}:v=0:a=1,"
        f"highpass=f=80,equalizer=f=3000:t=q:w=1.2:g=2.5,"
        f"acompressor=threshold=-18dB:ratio=3:attack=5:release=60[vout]"
    )
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", *args, "-filter_complex", "".join(flt_parts) + voice_chain, "-map", "[vout]", "-ar", str(SAMPLE_RATE), "-ac", "2", str(voice_bus)],
        check=True,
    )

    # 2. Synthesize music bed and cached SFX cues
    music_wav = work_dir / f"music_{music_mood}.wav"
    synthesize_music_bed(music_mood, total_duration_s + 0.5, music_wav, music_drops=music_drops)

    sfx_dir = work_dir / "sfx"
    sfx_list = [ev for ev in sfx_events if 0.0 <= ev.at_s < max(0.2, total_duration_s - 0.1)]
    sfx_inputs: list[str] = []
    sfx_filters: list[str] = []
    sfx_labels: list[str] = []
    for idx, ev in enumerate(sfx_list):
        c_wav = sfx_dir / f"{ev.kind}.wav"
        if not c_wav.exists():
            synthesize_sfx(ev.kind, c_wav)
        in_idx = 2 + idx
        sfx_inputs.extend(["-i", str(c_wav)])
        delay_ms = max(0, int(round(ev.at_s * 1000)))
        sfx_filters.append(
            f"[{in_idx}:a]aresample={SAMPLE_RATE},volume={ev.gain:.2f},adelay={delay_ms}|{delay_ms}[sx{idx}];"
        )
        sfx_labels.append(f"[sx{idx}]")

    # 3. Mix voice + deeply sidechain-ducked music (-4.3 dB bed + 12:1 sidechain) + SFX -> pre_norm.wav
    pre_norm = work_dir / "pre_norm.wav"
    mix_flt = (
        f"[0:a]asplit=2[v_main][v_sc];"
        f"[1:a]aresample={SAMPLE_RATE},volume=0.52[mus];"
        f"[mus][v_sc]sidechaincompress=threshold=0.010:ratio=12:attack=18:release=220:level_sc=1.5:makeup=1[ducked];"
    )
    all_mix_inputs = ["[v_main]", "[ducked]", *sfx_labels]
    mix_flt += "".join(sfx_filters)
    mix_flt += (
        f"{''.join(all_mix_inputs)}amix=inputs={len(all_mix_inputs)}:duration=first:normalize=0,"
        f"atrim=0:{total_duration_s:.4f}[mixed]"
    )
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-i",
            str(voice_bus),
            "-i",
            str(music_wav),
            *sfx_inputs,
            "-filter_complex",
            mix_flt,
            "-map",
            "[mixed]",
            "-ar",
            str(SAMPLE_RATE),
            "-ac",
            "2",
            str(pre_norm),
        ],
        check=True,
    )

    # 4. Two-pass EBU R128 loudnorm targeting -14 LUFS, -2.6 dBTP (lowpass=17.5k prevents AAC MDCT overshoot)
    pass1 = subprocess.run(
        [
            "ffmpeg",
            "-hide_banner",
            "-i",
            str(pre_norm),
            "-af",
            "lowpass=f=17500,loudnorm=I=-14:TP=-2.6:LRA=7:print_format=json",
            "-f",
            "null",
            "-",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    m = re.search(r"\{[^{}]*\"input_i\"[^{}]*\}", pass1.stderr, re.DOTALL)
    if m:
        stats = json.loads(m.group(0))
        ln_filter = (
            f"lowpass=f=17500,loudnorm=I=-14:TP=-2.6:LRA=7:linear=true:"
            f"measured_I={stats['input_i']}:measured_TP={stats['input_tp']}:"
            f"measured_LRA={stats['input_lra']}:measured_thresh={stats['input_thresh']}:"
            f"offset={stats['target_offset']}"
        )
    else:
        ln_filter = "lowpass=f=17500,loudnorm=I=-14:TP=-2.6:LRA=7"

    ext = out_audio_path.suffix.lower()
    codec_args = ["-c:a", "pcm_s16le"] if ext == ".wav" else ["-c:a", "aac", "-b:a", "192k"]
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-i",
            str(pre_norm),
            "-af",
            ln_filter,
            "-ar",
            str(SAMPLE_RATE),
            "-ac",
            "2",
            *codec_args,
            str(out_audio_path),
        ],
        check=True,
    )
    return out_audio_path
