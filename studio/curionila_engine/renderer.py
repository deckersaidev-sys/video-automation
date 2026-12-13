from __future__ import annotations

import asyncio
import hashlib
import json
import math
import re
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

from .audio_engine import SfxEvent, generate_scene_audio, master_audio_mix, probe_duration
from .camera_lighting import (
    CameraRigCache,
    ShotBeat,
    ShotSpec,
    TransitionKind,
    apply_atmosphere,
    apply_transition,
    ease_in_out_cubic,
)
from .channel_themes import get_channel_theme
from .config_loader import ChannelConfig, get_channel
from .fonts import load_font
from .motion_gfx import (
    CalloutSpec,
    ChapterCardSpec,
    composite_rgba,
    draw_progress_bar_inplace,
    render_chapter_card,
    render_comparison_bars,
    render_hook_overlay,
)
from .typography import (
    CaptionPhrase,
    CaptionRenderer,
    build_caption_phrases,
    build_srt_cues,
    format_srt_timestamp,
)


@dataclass
class SceneSpec:
    narration: str
    image_key: str
    heading: str = ""
    chapter_title: str | None = None
    transition: TransitionKind | None = None
    z0: float = 1.06
    z1: float = 1.18
    c0: tuple[float, float] = (0.5, 0.5)
    c1: tuple[float, float] = (0.5, 0.45)
    lut: str | None = None
    parallax: float = 0.03
    callout: dict[str, Any] | None = None  # {"trigger_word": ..., "big": ..., "small": ..., "number": ..., "compare": [...]}
    beats: list[dict[str, Any]] | None = None  # [{"trigger_word"|"at_rel_s", "zoom_delta", "cx_offset", "cy_offset", "angle_deg"}]


@dataclass
class VideoJobSpec:
    job_id: str
    channel_slug: str
    format: str = "short"  # "short" (9:16) | "long" (16:9)
    language: str = "es"
    title: str = ""
    hook_banner: str = ""
    hook_preset: str = "instant_action_punch"
    out_filename: str = "output.mp4"
    keywords: list[str] = field(default_factory=list)
    scenes: list[SceneSpec] = field(default_factory=list)
    disclosure_label: str = ""
    style_family: str = ""
    cta_variant: str = ""
    sources: list[str] = field(default_factory=list)
    progress_bar: str = "full"  # "full" | "none" | "always"
    caption_y_pct: float | None = None

    @classmethod
    def from_json(cls, path: Path) -> "VideoJobSpec":
        data = json.loads(path.read_text("utf-8"))
        scenes = [SceneSpec(**s) for s in data.pop("scenes", [])]
        return cls(**data, scenes=scenes)


def _accent_for_channel(ch: ChannelConfig) -> tuple[int, int, int]:
    return get_channel_theme(ch).accent_rgb


def _find_trigger_time(boundaries: list[dict], trigger_word: str | int, scene_start_s: float) -> float:
    if not trigger_word or trigger_word == 0 or not boundaries:
        return scene_start_s
    target = str(trigger_word).lower().strip()
    for b in boundaries:
        if target in b["text"].lower():
            return scene_start_s + b["offset"] / 1e7
    return scene_start_s + boundaries[0]["offset"] / 1e7


def _draw_number_callout(
    frame_rgb: np.ndarray,
    callout: CalloutSpec,
    t_s: float,
    language: str,
    preset: str,
    script: str | None,
    accent_rgb: tuple[int, int, int],
) -> np.ndarray:
    h, w = frame_rgb.shape[:2]
    p = min(1.0, max(0.0, (t_s - callout.start_s) / 0.42))
    fade = min(1.0, (t_s - callout.start_s) / 0.14, (callout.end_s - t_s) / 0.20)
    if fade <= 0.02:
        return frame_rgb

    if callout.bar_compare:
        la, va, lb, vb = callout.bar_compare
        bars = render_comparison_bars(
            w,
            h,
            p,
            fade,
            la,
            va,
            lb,
            vb,
            accent_rgb=(accent_rgb[0] / 255.0, accent_rgb[1] / 255.0, accent_rgb[2] / 255.0),
        )
        frame_rgb = composite_rgba(frame_rgb, bars)

    big_txt = callout.big_text
    if callout.target_number is not None and p < 0.99:
        m_suf = re.search(r"\d+(.*)$", callout.big_text.strip())
        suffix = m_suf.group(1) if m_suf else ""
        val = int(round(callout.target_number * ease_in_out_cubic(p)))
        big_txt = f"{val:,}{suffix}"

    f_big = load_font(146 if h > w else 108, language=language, preset=preset, role="heading", script=script)
    f_small = load_font(46 if h > w else 36, language=language, preset=preset, role="caption", script=script)

    card = Image.new("RGBA", (w, 290), (0, 0, 0, 0))
    dc = ImageDraw.Draw(card)
    alpha = int(255 * fade)
    bw = int(max(dc.textlength(big_txt, font=f_big), dc.textlength(callout.small_text or "", font=f_small)) + 96)
    bw = min(w - 96, max(360, bw))
    bx0 = (w - bw) // 2
    dc.rounded_rectangle(
        (bx0, 14, bx0 + bw, 272),
        radius=28,
        fill=(10, 14, 22, int(172 * fade)),
        outline=accent_rgb + (int(190 * fade),),
        width=3,
    )
    dc.text(
        (w // 2, 108),
        big_txt,
        font=f_big,
        fill=(255, 255, 255, alpha),
        anchor="mm",
        stroke_width=9,
        stroke_fill=(8, 12, 20, alpha),
    )
    if callout.small_text:
        dc.text(
            (w // 2, 214),
            callout.small_text,
            font=f_small,
            fill=accent_rgb + (alpha,),
            anchor="mm",
            stroke_width=5,
            stroke_fill=(8, 12, 20, alpha),
        )

    y_top = 215 if h > w else 150
    arr = np.asarray(card, dtype=np.float32)
    alpha_map = arr[..., 3:4] / 255.0
    fg = arr[..., :3]
    bg = frame_rgb[y_top : y_top + 290, 0:w].astype(np.float32)
    frame_rgb[y_top : y_top + 290, 0:w] = np.clip(bg * (1.0 - alpha_map) + fg * alpha_map, 0, 255).astype(np.uint8)
    return frame_rgb


async def render_video_job(
    job_dir: Path,
    spec: VideoJobSpec,
    offline_tts: bool = False,
    preview_only: bool = False,
    fps: int = 30,
    config_dir: Path | None = None,
    encode_preset: str = "veryfast",
    crf: int = 19,
    hook_overlay_rgba: Path | None = None,
    hook_overlay_secs: float = 0.95,
    hook_overlay_fade_s: float = 0.25,
) -> dict[str, Any]:
    ch = get_channel(spec.channel_slug, config_dir=config_dir)
    theme = get_channel_theme(ch)
    is_long = spec.format == "long"
    width, height = (1920, 1080) if is_long else (1080, 1920)
    lang_short = spec.language.split("-")[0].lower()
    voice = ch.voices.get(lang_short) or next(iter(ch.voices.values()), "es-MX-DaliaNeural")
    preset = ch.typography
    script = ch.font_script
    accent = _accent_for_channel(ch)
    accent_norm = (accent[0] / 255.0, accent[1] / 255.0, accent[2] / 255.0)

    art_dir = job_dir / "art"
    assets_dir = job_dir / "assets" / lang_short
    assets_dir.mkdir(parents=True, exist_ok=True)
    work_dir = job_dir / "work"
    work_dir.mkdir(parents=True, exist_ok=True)

    # 1. Generate narration audio concurrently + word boundaries + timeline assembly
    pad_s = 0.42 if is_long else 0.16
    t_cursor = 0.0
    scenes_meta: list[dict[str, Any]] = []
    shots: list[ShotSpec] = []
    phrases: list[CaptionPhrase] = []
    srt_cues: list[tuple[float, float, str]] = []
    callouts: list[CalloutSpec] = []
    chapters: list[ChapterCardSpec] = []
    sfx_events: list[SfxEvent] = [SfxEvent("hook_impact", 0.0, gain=0.52)]
    music_drops: list[tuple[float, float]] = []

    kw_set = {k.lower() for k in spec.keywords}

    tts_results = await asyncio.gather(
        *(
            generate_scene_audio(
                sc.narration,
                voice,
                assets_dir / f"{idx + 1:02d}.mp3",
                assets_dir / f"{idx + 1:02d}.json",
                offline_tts=offline_tts,
            )
            for idx, sc in enumerate(spec.scenes)
        )
    )

    for idx, sc in enumerate(spec.scenes):
        mp3_path = assets_dir / f"{idx + 1:02d}.mp3"
        _, bounds = tts_results[idx]
        raw_dur = probe_duration(mp3_path)
        scene_dur = math.ceil((raw_dur + pad_s) * fps) / fps
        sc_transition: TransitionKind = sc.transition or theme.default_transition  # type: ignore[assignment]

        # J-cut only when transition is non-hard-cut
        j_lead = 0.0 if sc_transition == "hard_cut" else (0.12 if (idx > 0 and t_cursor > 0.25) else 0.0)
        shot_start = max(0.0, t_cursor - j_lead)

        # Build mid-scene punch-in beats (explicit or auto per theme interval snapped to word boundaries)
        shot_beats: list[ShotBeat] = []
        if sc.beats:
            for b_cfg in sc.beats:
                trig = b_cfg.get("trigger_word")
                if trig:
                    b_t = _find_trigger_time(bounds, trig, t_cursor)
                else:
                    b_t = t_cursor + float(b_cfg.get("at_rel_s", 2.4))
                if shot_start + 0.35 < b_t < t_cursor + scene_dur - 0.35:
                    shot_beats.append(
                        ShotBeat(
                            at_s=b_t,
                            zoom_delta=float(b_cfg.get("zoom_delta", 0.10)),
                            cx_offset=float(b_cfg.get("cx_offset", 0.0)),
                            cy_offset=float(b_cfg.get("cy_offset", 0.0)),
                            angle_deg=float(b_cfg.get("angle_deg", 0.0)),
                        )
                    )
        elif not is_long and theme.auto_beat_interval_s > 0 and scene_dur > max(3.0, theme.auto_beat_interval_s + 1.1):
            rel_t = theme.auto_beat_interval_s
            step_idx = 0
            while rel_t < scene_dur - 1.1:
                target_abs = t_cursor + rel_t
                if bounds:
                    nearest = min(bounds, key=lambda b: abs((t_cursor + b["offset"] / 1e7) - target_abs))
                    b_t = t_cursor + nearest["offset"] / 1e7
                else:
                    b_t = target_abs
                if shot_start + 0.4 < b_t < t_cursor + scene_dur - 0.5:
                    shot_beats.append(
                        ShotBeat(
                            at_s=b_t,
                            zoom_delta=theme.beat_zoom_step if step_idx % 2 == 0 else round(theme.beat_zoom_step * 1.7, 3),
                            cx_offset=0.0 if step_idx % 2 == 0 else (0.02 if idx % 2 == 0 else -0.02),
                            cy_offset=-0.02 if step_idx % 2 == 0 else -0.03,
                            angle_deg=theme.beat_angle_deg if step_idx % 2 == 0 else -theme.beat_angle_deg,
                        )
                    )
                step_idx += 1
                rel_t += theme.auto_beat_interval_s

        shot_beats.sort(key=lambda b: b.at_s)
        dedup_beats: list[ShotBeat] = []
        for bt in shot_beats:
            if not dedup_beats or bt.at_s - dedup_beats[-1].at_s >= 0.8:
                dedup_beats.append(bt)
                sfx_events.append(SfxEvent("cut_tick", bt.at_s, gain=0.22))

        shot = ShotSpec(
            image_key=sc.image_key,
            start_s=shot_start,
            end_s=t_cursor + scene_dur,
            z0=sc.z0,
            z1=sc.z1,
            c0=sc.c0,
            c1=sc.c1,
            transition=sc_transition,
            parallax=sc.parallax,
            handheld_amp=0.004 * theme.handheld_amp,
            lut=sc.lut or ch.color_lut,
            particle_vy=-10.0 if idx % 2 == 0 else 8.0,
            beats=dedup_beats,
        )
        shots.append(shot)

        if idx > 0:
            if sc_transition == "hard_cut":
                sfx_events.append(SfxEvent("cut_tick", shot_start, gain=0.26))
            else:
                sfx_events.append(SfxEvent("whoosh", max(0.0, shot_start - 0.10), gain=0.34))

        if sc.chapter_title and is_long:
            chapters.append(ChapterCardSpec(index=len(chapters) + 1, title=sc.chapter_title, start_s=t_cursor))
            sfx_events.append(SfxEvent("chime", t_cursor + 0.05, gain=0.25))

        if sc.callout:
            c_st = _find_trigger_time(bounds, sc.callout.get("trigger_word", 0), t_cursor)
            c_en = min(t_cursor + scene_dur - 0.15, c_st + 2.6)
            cmp = sc.callout.get("compare")
            bar_cmp = (str(cmp[0]), float(cmp[1]), str(cmp[2]), float(cmp[3])) if cmp and len(cmp) == 4 else None
            callouts.append(
                CalloutSpec(
                    scene=idx + 1,
                    trigger_word=sc.callout.get("trigger_word", 0),
                    big_text=str(sc.callout.get("big", "")),
                    small_text=str(sc.callout.get("small", "")),
                    target_number=sc.callout.get("number"),
                    bar_compare=bar_cmp,
                    start_s=c_st,
                    end_s=c_en,
                )
            )
            sfx_events.append(SfxEvent("reveal_hit", c_st, gain=0.68))
            music_drops.append((max(0.0, c_st - 0.35), c_st + 0.10))

        if idx == len(spec.scenes) - 1 and len(spec.scenes) >= 3:
            music_drops.append((max(0.0, t_cursor - 0.25), t_cursor + 0.05))

        phrases.extend(build_caption_phrases(bounds, sc.narration, t_cursor, keywords=kw_set))
        srt_cues.extend(build_srt_cues(bounds, sc.narration, t_cursor))

        scenes_meta.append(
            {
                "scene": idx + 1,
                "start": round(t_cursor, 4),
                "duration": round(scene_dur, 4),
                "narration": sc.narration,
                "heading": sc.heading,
                "chapter_title": sc.chapter_title,
                "audio": str(mp3_path),
                "image_key": sc.image_key,
            }
        )
        t_cursor += scene_dur

    total_dur = t_cursor
    for i in range(len(shots) - 1):
        shots[i].end_s = shots[i + 1].start_s
    if shots:
        shots[-1].end_s = total_dur

    # Payoff riser + ending debate chime
    if total_dur > 4.5:
        sfx_events.append(SfxEvent("riser", max(1.0, total_dur * 0.52 - 1.1), gain=0.28))
        sfx_events.append(SfxEvent("chime", max(1.5, total_dur - 1.9), gain=0.28))

    # 2. Initialize visual rig & caption engine
    rig = CameraRigCache(art_dir, width, height, lut_name=ch.color_lut)
    cap_engine = CaptionRenderer(
        width,
        height,
        language=spec.language,
        preset=preset,
        script=script,
        accent_rgb=accent,
        center_y_pct=spec.caption_y_pct,
        theme=theme,
    )
    hook_preset = spec.hook_preset or ch.hook_preset
    hook_banner_txt = spec.hook_banner or (spec.scenes[0].heading if spec.scenes else spec.title)
    transition_durs = {
        "hard_cut": 0.0,
        "zoom_punch_cut": 0.14,
        "whip_pan": 0.20,
        "light_leak": 0.24,
        "crossfade": 0.28,
    }

    hook_ov_bbox: tuple[int, int, int, int] | None = None
    hook_ov_rgb: np.ndarray | None = None
    hook_ov_alpha: np.ndarray | None = None
    if hook_overlay_rgba is not None and hook_overlay_rgba.exists():
        im_ov = Image.open(hook_overlay_rgba).convert("RGBA")
        if im_ov.size != (width, height):
            im_ov = im_ov.resize((width, height), Image.Resampling.LANCZOS)
        arr_ov = np.asarray(im_ov)
        ys, xs = np.nonzero(arr_ov[..., 3] > 2)
        if len(ys) > 0:
            hy0, hy1 = int(ys.min()), int(ys.max()) + 1
            hx0, hx1 = int(xs.min()), int(xs.max()) + 1
            hook_ov_bbox = (hy0, hy1, hx0, hx1)
            hook_ov_rgb = arr_ov[hy0:hy1, hx0:hx1, :3].astype(np.float32)
            hook_ov_alpha = arr_ov[hy0:hy1, hx0:hx1, 3:4].astype(np.float32) / 255.0

    def render_frame(t_s: float) -> np.ndarray:
        shot_idx = 0
        for idx, sh in enumerate(shots):
            if sh.start_s <= t_s < sh.end_s or idx == len(shots) - 1:
                shot_idx = idx
                break
        cur_shot = shots[shot_idx]
        frame = rig.sample_camera(cur_shot, t_s)

        # Dynamic beat-matched transition near end of shot (0s on hard_cut)
        if shot_idx + 1 < len(shots):
            nxt_shot = shots[shot_idx + 1]
            xf_dur = transition_durs.get(nxt_shot.transition, 0.24)
            if xf_dur > 0.0 and t_s > cur_shot.end_s - xf_dur:
                nxt_frame = rig.sample_camera(nxt_shot, t_s)
                prog = (t_s - (cur_shot.end_s - xf_dur)) / xf_dur
                frame = apply_transition(frame, nxt_frame, prog, nxt_shot.transition)

        lut_name = cur_shot.lut or ch.color_lut
        frame = apply_atmosphere(
            frame,
            rig,
            t_s,
            1.0 / fps,
            lut_name=lut_name,
            particle_vy=cur_shot.particle_vy,
            use_rays=theme.use_rays,
            use_particles=theme.use_particles,
            particle_rgb=theme.particle_rgb,
            particle_count=theme.particle_count,
            grain_boost=theme.grain_boost,
            vignette_strength=theme.vignette_strength,
        )

        # Hook Catch Engine (0.0s - 2.35s)
        skip_banner_overlap = (
            hook_ov_bbox is not None
            and t_s <= hook_overlay_secs
            and hook_preset in ("question_banner", "split_ab_tease")
        )
        if t_s <= 2.35 and not skip_banner_overlap:
            hook_rgba = render_hook_overlay(
                width,
                height,
                t_s,
                hook_preset,  # type: ignore[arg-type]
                hook_banner_txt,
                accent_rgb=accent_norm,
            )
            if hook_rgba is not None:
                frame = composite_rgba(frame, hook_rgba)
            if hook_preset in ("question_banner", "split_ab_tease"):
                frame = cap_engine.draw_hook_banner_text(frame, hook_banner_txt, t_s)

        # Continuous full-video progress bar (0% -> 100%) rendered directly in ROI
        if (spec.progress_bar == "full" and theme.progress_bar_default == "full" and not is_long) or spec.progress_bar == "always":
            frame = draw_progress_bar_inplace(frame, t_s / max(0.01, total_dur), accent_norm)

        # 16:9 Chapter title cards
        for chap in chapters:
            if chap.start_s <= t_s <= chap.start_s + chap.duration_s:
                cp = (t_s - chap.start_s) / chap.duration_s
                c_rgba = render_chapter_card(
                    width,
                    height,
                    chap.index,
                    chap.title,
                    cp,
                    accent_rgb=accent_norm,
                )
                frame = composite_rgba(frame, c_rgba)

        # Callouts
        for co in callouts:
            if co.start_s <= t_s < co.end_s:
                frame = _draw_number_callout(frame, co, t_s, spec.language, preset, script, accent)

        # Active-word kinetic captions
        active_phrase = None
        for ph in phrases:
            if ph.start_s <= t_s <= ph.end_s:
                active_phrase = ph
                break
        if active_phrase is not None:
            frame = cap_engine.overlay_phrase(frame, active_phrase, t_s)

        # Subtle disclosure label only when explicitly set
        if t_s >= 2.2 and spec.disclosure_label:
            frame = cap_engine.overlay_badge(frame, spec.disclosure_label, pos=(46, 190 if height > width else 42))

        # Inline top-sky hook title overlay (avoids a 2nd H.264 pass)
        if hook_ov_bbox is not None and hook_ov_rgb is not None and hook_ov_alpha is not None and t_s <= hook_overlay_secs:
            fade_st = max(0.05, hook_overlay_secs - hook_overlay_fade_s)
            alpha_scale = 1.0 if t_s <= fade_st else max(0.0, 1.0 - (t_s - fade_st) / max(1e-4, hook_overlay_fade_s))
            if alpha_scale > 0.01:
                hy0, hy1, hx0, hx1 = hook_ov_bbox
                a = hook_ov_alpha * alpha_scale
                bg = frame[hy0:hy1, hx0:hx1].astype(np.float32)
                frame[hy0:hy1, hx0:hx1] = np.clip(bg * (1.0 - a) + hook_ov_rgb * a, 0, 255).astype(np.uint8)

        return frame

    if preview_only:
        preview_times = [0.4, total_dur * 0.28, total_dur * 0.62, max(0.5, total_dur - 1.0)]
        previews: list[str] = []
        for k, tt in enumerate(preview_times):
            img = Image.fromarray(render_frame(min(tt, max(0.0, total_dur - 0.05))))
            out_p = job_dir / f"preview-{k}.jpg"
            img.save(out_p, quality=90)
            previews.append(str(out_p))
        return {"mode": "preview", "previews": previews, "duration_seconds": total_dur}

    # 3. Master audio (EQ + deep sidechain music + breath gaps + SFX + 2-pass -14 LUFS)
    master_audio = work_dir / "master_audio.wav"
    master_audio_mix(
        scenes_meta,
        sfx_events,
        ch.music_mood or theme.music_mood,
        total_dur,
        master_audio,
        work_dir / "audio_tmp",
        music_drops=music_drops,
    )

    # 4. Single-pass H.264 + AAC encode & faststart mux via pipe to ffmpeg
    dest_mp4 = job_dir / spec.out_filename
    nf = max(1, round(total_dur * fps))
    proc = subprocess.Popen(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-s",
            f"{width}x{height}",
            "-r",
            str(fps),
            "-i",
            "-",
            "-i",
            str(master_audio),
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-c:v",
            "libx264",
            "-preset",
            encode_preset,
            "-crf",
            str(crf),
            "-g",
            str(fps * 2),
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-ar",
            "48000",
            "-b:a",
            "192k",
            "-movflags",
            "+faststart",
            "-t",
            f"{total_dur:.3f}",
            str(dest_mp4),
        ],
        stdin=subprocess.PIPE,
    )
    assert proc.stdin is not None
    for n in range(nf):
        frame_rgb = render_frame(n / fps)
        proc.stdin.write(frame_rgb.tobytes())
    proc.stdin.close()
    rc = proc.wait()
    if rc != 0:
        raise RuntimeError(f"ffmpeg video+audio encode exited with code {rc}")

    # 6. Write SRT matching exact reviewed script
    srt_text = "".join(
        f"{n}\n{format_srt_timestamp(a)} --> {format_srt_timestamp(b)}\n{txt}\n\n"
        for n, (a, b, txt) in enumerate(srt_cues, 1)
    )
    dest_mp4.with_suffix(".srt").write_text(srt_text, "utf-8-sig")

    # 7. Write reviewed-scripts.json & chapters.txt if long-form
    reviewed = {
        lang_short: {
            "voice": voice,
            "scenes": [s.narration for s in spec.scenes],
            "headings": [s.heading for s in spec.scenes],
        }
    }
    (job_dir / "reviewed-scripts.json").write_text(json.dumps(reviewed, ensure_ascii=False, indent=2), "utf-8")

    chapters_txt_path = None
    if is_long and chapters:
        lines = []
        for chap in chapters:
            mm, ss = divmod(int(round(chap.start_s)), 60)
            lines.append(f"{mm:02d}:{ss:02d} {chap.title}")
        chapters_txt_path = job_dir / "chapters.txt"
        chapters_txt_path.write_text("\n".join(lines) + "\n", "utf-8")

    report = {
        "job_id": spec.job_id,
        "channel_slug": spec.channel_slug,
        "format": spec.format,
        "aspect_ratio": f"{width}x{height}",
        "language": lang_short,
        "file": dest_mp4.name,
        "duration_seconds": round(probe_duration(dest_mp4), 3),
        "style": spec.style_family or ch.style_archetype,
        "theme": theme.to_report(),
        "hook_preset": hook_preset,
        "voice": voice,
        "title": spec.title,
        "scenes": [{k: v for k, v in s.items() if k != "audio"} for s in scenes_meta],
        "chapters_file": chapters_txt_path.name if chapters_txt_path else None,
        "video_sha256": hashlib.sha256(dest_mp4.read_bytes()).hexdigest(),
        "script_sha256": hashlib.sha256((job_dir / "reviewed-scripts.json").read_bytes()).hexdigest(),
    }
    (job_dir / "render-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), "utf-8")
    return report
