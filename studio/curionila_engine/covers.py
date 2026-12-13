from __future__ import annotations

import json
import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

from .audio_engine import probe_duration
from .fonts import load_font


def _extract_frame(video_path: Path, t_s: float, size: tuple[int, int]) -> Image.Image:
    with tempfile.NamedTemporaryFile(suffix=".png") as tf:
        subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-ss", f"{t_s:.3f}", "-i", str(video_path), "-frames:v", "1", tf.name],
            check=True,
        )
        return Image.open(tf.name).convert("RGB").resize(size, Image.LANCZOS)


def _load_clean_cover_bg(job_dir: Path, video_path: Path, t_s: float, size: tuple[int, int]) -> Image.Image:
    """Loads clean scene hero artwork from job_dir/art/ without burned-in captions or progress bars."""
    key = "01"
    job_json = job_dir / "job.json"
    if job_json.exists():
        try:
            data = json.loads(job_json.read_text("utf-8"))
            scenes = data.get("scenes") or []
            if scenes and isinstance(scenes[0], dict) and scenes[0].get("image_key"):
                key = str(scenes[0]["image_key"])
        except Exception:
            key = "01"

    art_dir = job_dir / "art"
    for ext in (".png", ".jpg", ".jpeg", ".webp"):
        cand = art_dir / f"{key}{ext}"
        if cand.exists():
            im = Image.open(cand).convert("RGB")
            tw, th = size
            target_ar = tw / th
            iw, ih = im.size
            cur_ar = iw / ih
            if cur_ar > target_ar:
                crop_w = int(round(ih * target_ar))
                x0 = max(0, (iw - crop_w) // 2)
                im = im.crop((x0, 0, x0 + crop_w, ih))
            elif cur_ar < target_ar:
                crop_h = int(round(iw / target_ar))
                y0 = max(0, (ih - crop_h) // 2)
                im = im.crop((0, y0, iw, y0 + crop_h))
            return im.resize(size, Image.LANCZOS)

    return _extract_frame(video_path, t_s, size)


def _fit_lines(
    draw: ImageDraw.ImageDraw,
    lines: list[str],
    max_w: int,
    language: str,
    preset: str,
    start_sz: int,
    role: str = "heading",
):
    sz = start_sz
    while sz > 38:
        f = load_font(sz, language=language, preset=preset, role=role)
        if all(draw.textlength(l, font=f) <= max_w for l in lines):
            return f
        sz -= 4
    return load_font(sz, language=language, preset=preset, role=role)


def _draw_top_sky_title(
    img_rgba: Image.Image,
    lines: list[str],
    language: str,
    preset: str,
    accent: str,
    series_badge: str = "",
    soft_scrim: bool = True,
) -> None:
    """Draws the hook title cleanly in the upper sky zone (y=185..445) in the channel's caption font."""
    import numpy as np

    w, h = img_rgba.size
    if soft_scrim:
        scrim_h = 460
        ys = np.linspace(0.0, 1.0, scrim_h, dtype=np.float32)
        alpha_col = np.where(ys < 0.55, 112.0, 112.0 * (1.0 - (ys - 0.55) / 0.45))
        scrim = np.zeros((h, w, 4), dtype=np.uint8)
        scrim[:scrim_h, :, 0] = 10
        scrim[:scrim_h, :, 1] = 14
        scrim[:scrim_h, :, 2] = 24
        scrim[:scrim_h, :, 3] = np.clip(alpha_col[:, None], 0, 112).astype(np.uint8)
        composited = Image.alpha_composite(img_rgba, Image.fromarray(scrim, mode="RGBA"))
        img_rgba.paste(composited)

    d = ImageDraw.Draw(img_rgba)
    lang_short = language.split("-")[0].lower()
    is_indic = lang_short in ("hi", "ml")
    start_sz = 88 if not is_indic else 74
    font = _fit_lines(d, lines, w - 140, language=language, preset=preset, start_sz=start_sz, role="caption")
    lh = font.size * 1.18
    total_txt_h = lh * len(lines)
    y0 = 205 if total_txt_h <= 235 else max(182, 435 - total_txt_h)

    if series_badge:
        bf = load_font(28, language=language, preset=preset, role="caption")
        bw = int(d.textlength(series_badge, font=bf)) + 36
        d.rounded_rectangle(((w - bw) // 2, 145, (w + bw) // 2, 185), radius=12, fill=(10, 14, 24, 185))
        d.text((w / 2, 165), series_badge, font=bf, fill=accent, anchor="mm")
        y0 = max(y0, 202)

    stroke_w = max(6, font.size // 12)
    for i, line in enumerate(lines):
        col = accent if i == len(lines) - 1 else "#FFFFFF"
        ly = y0 + i * lh
        # Soft drop shadow
        d.text((w / 2, ly + 6), line, font=font, fill=(8, 12, 20, 175), anchor="ma")
        d.text(
            (w / 2, ly),
            line,
            font=font,
            fill=col,
            anchor="ma",
            stroke_width=stroke_w,
            stroke_fill="#080C14",
        )


def generate_hook_title_rgba(
    job_dir: Path,
    hook_lines: str,
    language: str = "es",
    preset: str = "cinematic_serif_sans",
    accent: str = "#FFD23F",
    series_badge: str = "",
) -> Path:
    """Renders a transparent 1080x1920 RGBA hook title overlay leaving the central subject uncovered."""
    w, h = 1080, 1920
    canvas = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    lang_short = language.split("-")[0].lower()
    is_indic = lang_short in ("hi", "ml")
    lines = [l.strip() if is_indic else l.strip().upper() for l in hook_lines.split("|") if l.strip()]
    if not lines:
        lines = ["CURIONILA"]

    _draw_top_sky_title(canvas, lines, language=language, preset=preset, accent=accent, series_badge=series_badge, soft_scrim=False)
    pub = job_dir / "publishing"
    pub.mkdir(parents=True, exist_ok=True)
    out = pub / f"hook-title-{lang_short}.png"
    canvas.save(out)
    return out


def generate_short_cover(
    job_dir: Path,
    video_path: Path,
    hook_lines: str,
    language: str = "es",
    preset: str = "cinematic_serif_sans",
    t_s: float = 1.5,
    accent: str = "#FFD23F",
    series_badge: str = "",
) -> Path:
    """Unified 9:16 Shorts cover generator supporting Latin, Hindi Devanagari, and Malayalam via HarfBuzz/raqm."""
    w, h = 1080, 1920
    img = _load_clean_cover_bg(job_dir, video_path, t_s, (w, h)).convert("RGBA")

    lang_short = language.split("-")[0].lower()
    is_indic = lang_short in ("hi", "ml")
    lines = [l.strip() if is_indic else l.strip().upper() for l in hook_lines.split("|") if l.strip()]
    if not lines:
        lines = ["CURIONILA"]

    _draw_top_sky_title(img, lines, language=language, preset=preset, accent=accent, series_badge=series_badge, soft_scrim=True)
    img_rgb = img.convert("RGB")

    pub = job_dir / "publishing"
    pub.mkdir(parents=True, exist_ok=True)
    out = pub / f"cover-{lang_short}.png"
    img_rgb.save(out)

    # Grid crop preview sheet (9:16 + IG 4:5 + YT small)
    grid = img_rgb.crop((0, (h - 1350) // 2, w, (h + 1350) // 2)).resize((360, 450))
    small = img_rgb.resize((180, 320))
    sheet = Image.new("RGB", (940, 640), "#1E1E24")
    sheet.paste(img_rgb.resize((360, 640)), (0, 0))
    sheet.paste(grid, (380, 95))
    sheet.paste(small, (760, 160))
    sheet.save(pub / "thumb-check.jpg", quality=88)
    (pub / "thumb.json").write_text(
        json.dumps({"hook": lines, "series_badge": series_badge, "frame_seconds": t_s, "file": out.name}, ensure_ascii=False, indent=2),
        "utf-8",
    )
    return out


def bake_hook_intro(
    src_video: Path,
    cover_path: Path,
    dst_video: Path,
    secs: float = 0.95,
    fade_out_s: float = 0.25,
) -> Path:
    """Overlays transparent top-sky hook title with smooth fade-out onto live frame 0 without jumping."""
    if src_video.resolve() == dst_video.resolve():
        raise ValueError("dst_video must not overwrite src_video in-place")
    dur = probe_duration(src_video)
    fade_start = max(0.05, secs - fade_out_s)
    flt = (
        f"[1:v]scale=1080:1920,format=rgba,fade=t=out:st={fade_start:.2f}:d={fade_out_s:.2f}:alpha=1[c];"
        f"[0:v][c]overlay=0:0:enable='between(t,0,{secs:.2f})'[v]"
    )
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-i",
            str(src_video),
            "-framerate",
            "30",
            "-loop",
            "1",
            "-t",
            f"{secs:.2f}",
            "-i",
            str(cover_path),
            "-filter_complex",
            flt,
            "-map",
            "[v]",
            "-map",
            "0:a?",
            "-c:v",
            "libx264",
            "-crf",
            "18",
            "-preset",
            "fast",
            "-c:a",
            "copy",
            "-movflags",
            "+faststart",
            str(dst_video),
        ],
        check=True,
    )
    dur2 = probe_duration(dst_video)
    if abs(dur2 - dur) > 0.15:
        raise RuntimeError(f"Duration shifted during hook bake: {dur:.2f} -> {dur2:.2f}")
    return dst_video


def generate_longform_ab_thumbnails(
    job_dir: Path,
    video_path: Path,
    headline_a: str,
    headline_b: str,
    language: str = "en",
    preset: str = "editorial_clean",
    t_a: float = 2.5,
    t_b: float = 12.0,
    accent: str = "#FFD23F",
) -> dict[str, Path]:
    """Generates two distinct 1280x720 16:9 YouTube thumbnails ready for Test & Compare."""
    w, h = 1280, 720
    pub = job_dir / "publishing"
    pub.mkdir(parents=True, exist_ok=True)

    # Variant A: dark editorial split panel on left + bright frame on right
    img_a = _extract_frame(video_path, t_a, (w, h))
    overlay_a = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    da = ImageDraw.Draw(overlay_a)
    da.rectangle((0, 0, 620, h), fill=(14, 18, 28, 224))
    da.rectangle((614, 0, 622, h), fill=accent)
    lines_a = [l.strip().upper() for l in headline_a.split("|") if l.strip()][:3]
    fa = _fit_lines(da, lines_a, 540, language=language, preset=preset, start_sz=96)
    lh_a = fa.size * 1.15
    ya = (h - lh_a * len(lines_a)) / 2
    for i, ln in enumerate(lines_a):
        da.text((52, ya + i * lh_a), ln, font=fa, fill=accent if i == len(lines_a) - 1 else "#FFFFFF")
    out_a = pub / "thumb-A.png"
    Image.alpha_composite(img_a.convert("RGBA"), overlay_a).convert("RGB").save(out_a)

    # Variant B: full-bleed drama + bottom high-contrast bar + top curiosity tag
    img_b = _extract_frame(video_path, t_b, (w, h))
    overlay_b = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    db = ImageDraw.Draw(overlay_b)
    db.rectangle((0, h - 220, w, h), fill=(12, 14, 20, 232))
    db.rectangle((0, h - 226, w, h - 220), fill=accent)
    lines_b = [l.strip().upper() for l in headline_b.split("|") if l.strip()][:2]
    fb = _fit_lines(db, lines_b, w - 120, language=language, preset=preset, start_sz=86)
    lh_b = fb.size * 1.12
    yb = h - 205 + (205 - lh_b * len(lines_b)) / 2
    for i, ln in enumerate(lines_b):
        db.text((w // 2, yb + i * lh_b), ln, font=fb, fill="#FFFFFF" if i == 0 else accent, anchor="ma")
    out_b = pub / "thumb-B.png"
    Image.alpha_composite(img_b.convert("RGBA"), overlay_b).convert("RGB").save(out_b)

    # Mobile-legibility comparison sheet
    sheet = Image.new("RGB", (1320, 560), "#1C1E24")
    sheet.paste(Image.open(out_a).resize((640, 360)), (10, 10))
    sheet.paste(Image.open(out_b).resize((640, 360)), (670, 10))
    sheet.paste(Image.open(out_a).resize((260, 146)), (190, 392))
    sheet.paste(Image.open(out_b).resize((260, 146)), (850, 392))
    check = pub / "thumb-ab-check.jpg"
    sheet.save(check, quality=88)

    return {"thumb_a": out_a, "thumb_b": out_b, "check_sheet": check}
