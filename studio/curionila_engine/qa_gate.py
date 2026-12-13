from __future__ import annotations

import hashlib
import json
import math
import re
import subprocess
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

from .config_loader import load_policy
from .fonts import load_font


def _run(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace")


def measure_frame0_luma(video_path: Path, assets_dir: Path) -> float:
    f0 = assets_dir / "qa-frame0.png"
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-ss", "0.0", "-i", str(video_path), "-frames:v", "1", str(f0)],
        check=True,
    )
    arr = np.asarray(Image.open(f0).convert("L"), dtype=np.float32)
    return float(arr.mean())


def lint_metadata(title: str, fb_caption: str | None = None, policy: dict[str, Any] | None = None) -> list[str]:
    pol = policy or load_policy()
    errs: list[str] = []
    max_len = int(pol["title_rules"]["max_length"])
    bad_re = re.compile(pol["title_rules"]["forbidden_regex"])
    if len(title) > max_len:
        errs.append(f"Title too long ({len(title)} > {max_len})")
    if bad_re.search(title):
        errs.append("Title contains forbidden '|' or '#N' series suffix")

    if fb_caption is not None:
        if pol["caption_rules"]["facebook_strip_urls"] and re.search(r"https?://", fb_caption, re.I):
            errs.append("Facebook caption contains outbound URL")
        for term in pol["caption_rules"]["facebook_forbidden_internal_terms"]:
            if term.lower() in fb_caption.lower():
                errs.append(f"Facebook caption contains internal note term: {term}")
    return errs


def _parse_fps(rate_str: str | None) -> float:
    if not rate_str:
        return 30.0
    if "/" in rate_str:
        num, den = rate_str.split("/", 1)
        try:
            d = float(den)
            return float(num) / d if d > 0 else 30.0
        except ValueError:
            return 30.0
    try:
        v = float(rate_str)
        return v if v > 0 else 30.0
    except ValueError:
        return 30.0


def run_qa_gate(
    job_dir: Path,
    video_path: Path | None = None,
    fb_caption: str | None = None,
    config_dir: Path | None = None,
) -> dict[str, Any]:
    policy = load_policy(config_dir)
    thresh = policy["qa_thresholds"]

    report_path = job_dir / "render-report.json"
    report = json.loads(report_path.read_text("utf-8"))
    video = video_path or (job_dir / report["file"])
    lang = report.get("language", "es")
    scripts = json.loads((job_dir / "reviewed-scripts.json").read_text("utf-8"))
    approved_scenes = scripts[lang]["scenes"]

    assets_dir = job_dir / "assets" / lang
    assets_dir.mkdir(parents=True, exist_ok=True)
    failures: list[str] = []

    # 1. ffprobe stream verification
    probe = json.loads(
        _run("ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(video)).stdout
    )
    v_stream = next(s for s in probe["streams"] if s["codec_type"] == "video")
    a_stream = next(s for s in probe["streams"] if s["codec_type"] == "audio")
    w, h = int(v_stream["width"]), int(v_stream["height"])
    if (w, h) not in ((1080, 1920), (1920, 1080)):
        failures.append(f"Invalid resolution {w}x{h}")
    if v_stream["codec_name"] != "h264" or a_stream["codec_name"] != "aac":
        failures.append(f"Invalid codecs {v_stream['codec_name']}/{a_stream['codec_name']}")
    if int(a_stream["sample_rate"]) != int(thresh["required_sample_rate"]) or int(a_stream["channels"]) != 2:
        failures.append(f"Invalid audio format {a_stream['sample_rate']}Hz {a_stream['channels']}ch")

    dur = float(probe["format"]["duration"])
    vid_fps = _parse_fps(v_stream.get("r_frame_rate") or v_stream.get("avg_frame_rate"))
    nb_frames_raw = v_stream.get("nb_frames")
    max_frame_idx = (
        max(0, int(nb_frames_raw) - 1)
        if nb_frames_raw and str(nb_frames_raw).isdigit() and int(nb_frames_raw) > 0
        else max(0, int(round(dur * vid_fps)) - 2)
    )

    def _ts_to_fnum(t_s: float) -> int:
        return max(0, min(max_frame_idx, int(round(max(0.0, t_s) * vid_fps))))

    # Pre-plan all timestamps needed across frame0 + contact sheets
    scenes = report["scenes"]
    shots = [("cover 0.2s", 0.2)] + [(f"scene {s['scene']}", s["start"] + s["duration"] * 0.55) for s in scenes]
    sz_sample_t = min(dur * 0.45, 3.0)

    srt_path = video.with_suffix(".srt")
    if not srt_path.exists():
        srt_path = (job_dir / report["file"]).with_suffix(".srt")
    srt_raw = srt_path.read_text("utf-8-sig") if srt_path.exists() else ""
    cues_matches = re.findall(r"(\d+):(\d+):(\d+),(\d+) --> (\d+):(\d+):(\d+),(\d+)", srt_raw) if srt_raw else []
    mids = [
        ((int(c[0]) * 3600 + int(c[1]) * 60 + int(c[2]) + int(c[3]) / 1000) + (int(c[4]) * 3600 + int(c[5]) * 60 + int(c[6]) + int(c[7]) / 1000)) / 2
        for c in cues_matches[:12]
    ]
    t_samples = [(s["scene"], s["start"] + s["duration"] * f) for s in scenes for f in (0.25, 0.75)]

    all_ts = [0.0, sz_sample_t] + [t_s for _, t_s in shots] + mids + [tt for _, tt in t_samples]
    unique_fnums = sorted({_ts_to_fnum(ts) for ts in all_ts})

    # 2. Single-pass full video decode + batched select+scale JPEG extraction (eliminates ~33 ffmpeg spawns + duplicate decode)
    for stale in assets_dir.glob("qa_sel_*.jpg"):
        stale.unlink(missing_ok=True)
    sel_expr = "+".join(f"eq(n\\,{fn})" for fn in unique_fnums)
    scale_w = 540 if h > w else 960
    dec = _run(
        "ffmpeg",
        "-y",
        "-v",
        "error",
        "-i",
        str(video),
        "-vf",
        f"select={sel_expr},scale={scale_w}:-2",
        "-vsync",
        "0",
        str(assets_dir / "qa_sel_%04d.jpg"),
    )
    if dec.returncode != 0 or dec.stderr.strip():
        failures.append(f"Decode errors: {dec.stderr.strip() or f'exit {dec.returncode}'}")

    extracted = sorted(assets_dir.glob("qa_sel_*.jpg"))
    frames_by_fnum: dict[int, Path] = {}
    for fn, fp in zip(unique_fnums, extracted):
        frames_by_fnum[fn] = fp

    def _get_frame_img(t_s: float) -> Image.Image:
        fn = _ts_to_fnum(t_s)
        fp = frames_by_fnum.get(fn)
        if fp is None and frames_by_fnum:
            nearest_fn = min(frames_by_fnum.keys(), key=lambda k: abs(k - fn))
            if abs(nearest_fn - fn) <= 2:
                fp = frames_by_fnum[nearest_fn]
        if fp is not None and fp.exists():
            return Image.open(fp).convert("RGB")
        # Defensive single-frame fallback only if select missed an edge index
        fb = assets_dir / f"qa-fallback-{fn}.jpg"
        subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-ss", f"{t_s:.3f}", "-i", str(video), "-frames:v", "1", "-vf", f"scale={scale_w}:-2", str(fb)],
            check=True,
        )
        frames_by_fnum[fn] = fb
        return Image.open(fb).convert("RGB")

    # 3. Loudness & true peak check via loudnorm stats (-vn skips redundant H.264 decode -> ~4x faster)
    ln = _run("ffmpeg", "-hide_banner", "-i", str(video), "-vn", "-af", "loudnorm=I=-14:TP=-1.0:LRA=7:print_format=json", "-f", "null", "-")
    m = re.search(r"\{[^{}]*\"input_i\"[^{}]*\}", ln.stderr, re.DOTALL)
    lufs = None
    true_peak = None
    if m:
        stats = json.loads(m.group(0))
        lufs = float(stats["input_i"])
        true_peak = float(stats["input_tp"])
        if not (thresh["lufs_min"] <= lufs <= thresh["lufs_max"]):
            failures.append(f"Integrated loudness {lufs:.2f} LUFS out of [{thresh['lufs_min']}, {thresh['lufs_max']}]")
        if true_peak > thresh["max_true_peak_db"]:
            failures.append(f"True peak {true_peak:.2f} dBTP exceeds {thresh['max_true_peak_db']}")
    else:
        failures.append("Could not measure loudnorm stats")

    # 4. Natural pauses check (measure on clean voice_bus.wav when present so ambient music bed doesn't mask pauses)
    voice_bus_candidates = [
        job_dir / "work" / "audio_tmp" / "voice_bus.wav",
        job_dir / "work" / "voice_bus.wav",
    ]
    pause_target = next((c for c in voice_bus_candidates if c.exists()), video)
    sil = _run(
        "ffmpeg",
        "-hide_banner",
        "-i",
        str(pause_target),
        "-af",
        "silencedetect=noise=-35dB:d=0.18",
        "-vn",
        "-sn",
        "-f",
        "null",
        "-",
    )
    pauses = len(re.findall(r"silence_start:", sil.stderr))
    if pauses < int(thresh["min_pauses"]):
        failures.append(f"Too few natural pauses ({pauses} < {thresh['min_pauses']})")

    # 5. Exact SRT comparison & timing check
    if not srt_path.exists():
        failures.append(f"Missing SRT file: {srt_path.name}")
    else:
        sec = [
            int(hh) * 3600 + int(mm) * 60 + int(ss) + int(ms) / 1000.0
            for hh, mm, ss, ms in re.findall(r"(\d{2}):(\d{2}):(\d{2}),(\d{3})", srt_raw)
        ]
        if not sec or not all(0 <= t <= dur + 0.2 for t in sec):
            failures.append("SRT timestamps out of bounds")
        norm = lambda s: re.sub(r"\s+", "", s)
        cap_joined = "".join("".join(b.splitlines()[2:]) for b in srt_raw.strip().split("\n\n"))
        if norm(cap_joined) != norm("".join(approved_scenes)):
            failures.append("SRT caption text does not match reviewed script")

    # 6. Frame-0 brightness check (prevents black FB thumbnails)
    f0_im = _get_frame_img(0.0).convert("L")
    f0_luma = float(np.asarray(f0_im, dtype=np.float32).mean())
    if f0_luma < float(thresh["frame0_min_mean_luma"]):
        failures.append(f"Frame 0 too dark (mean luma {f0_luma:.1f} < {thresh['frame0_min_mean_luma']})")

    # 7. Title + caption policy lint
    failures.extend(lint_metadata(report.get("title", "Untitled"), fb_caption=fb_caption, policy=policy))

    # 8. Visual contact sheets constructed from single-pass extracted frames
    thumb_w, thumb_h = (360, 640) if h > w else (480, 270)
    cols = 4
    rows = math.ceil(len(shots) / cols)
    scene_sheet = Image.new("RGB", (cols * thumb_w, rows * (thumb_h + 32)), "#0F141E")
    for idx, (lbl, t_s) in enumerate(shots):
        im = _get_frame_img(t_s).resize((thumb_w, thumb_h))
        x, y = (idx % cols) * thumb_w, (idx // cols) * (thumb_h + 32)
        scene_sheet.paste(im, (x, y + 32))
        ImageDraw.Draw(scene_sheet).text((x + 10, y + 8), f"{lbl} @ {t_s:.1f}s", fill="white")
    scene_sheet.save(job_dir / "scene-review.jpg", quality=88)

    # Safe-zone verification sheet (draws YT Shorts / IG HUD exclusion overlays)
    target_sz = (540, 960) if h > w else (960, 540)
    sz_im = _get_frame_img(sz_sample_t).resize(target_sz).convert("RGBA")
    sw, sh = sz_im.size
    ov = Image.new("RGBA", (sw, sh), (0, 0, 0, 0))
    ds = ImageDraw.Draw(ov)
    if h > w:
        ds.rectangle((0, 0, sw, int(sh * (160 / 1920))), fill=(220, 60, 50, 75))
        ds.rectangle((int(sw * (890 / 1080)), int(sh * (650 / 1920)), sw, sh), fill=(220, 60, 50, 75))
        ds.rectangle((0, int(sh * (1500 / 1920)), sw, sh), fill=(220, 60, 50, 75))
        ds.rectangle(
            (int(sw * (80 / 1080)), int(sh * (210 / 1920)), int(sw * (880 / 1080)), int(sh * (1450 / 1920))),
            outline=(46, 220, 130, 220),
            width=3,
        )
    else:
        ds.rectangle((int(sw * (120 / 1920)), int(sh * (80 / 1080)), sw - int(sw * (120 / 1920)), sh - int(sh * (60 / 1080))), outline=(46, 220, 130, 220), width=3)
    sz_out = Image.alpha_composite(sz_im, ov).convert("RGB")
    sz_out.save(job_dir / "safezone-check.jpg", quality=88)

    # Caption & timing sheets
    if mids:
        cw, ch_px = (430, 120) if h > w else (480, 96)
        c_rows = math.ceil(len(mids) / 3)
        cap_sheet = Image.new("RGB", (3 * cw, c_rows * ch_px), "#141820")
        for idx, tm in enumerate(mids):
            im = _get_frame_img(tm)
            fw, fh = im.size
            crop = im.crop((0, int(fh * 0.62), fw, int(fh * 0.80))) if h > w else im.crop((0, int(fh * 0.72), fw, fh))
            cap_sheet.paste(crop.resize((cw, ch_px)), ((idx % 3) * cw, (idx // 3) * ch_px))
        cap_sheet.save(job_dir / "caption-review.jpg", quality=85)

    t_cols = 4
    t_rows = math.ceil(len(t_samples) / t_cols)
    tw_px, th_px = (240, 426) if h > w else (320, 180)
    t_sheet = Image.new("RGB", (t_cols * tw_px, t_rows * (th_px + 24)), "#11141B")
    for idx, (sc_num, tt) in enumerate(t_samples):
        im = _get_frame_img(tt).resize((tw_px, th_px))
        x, y = (idx % t_cols) * tw_px, (idx // t_cols) * (th_px + 24)
        t_sheet.paste(im, (x, y + 24))
        ImageDraw.Draw(t_sheet).text((x + 6, y + 4), f"s{sc_num} @ {tt:.1f}s", fill="white")
    t_sheet.save(job_dir / "timing-review.jpg", quality=85)

    # Indic shaping check sheet if Hindi or Malayalam
    indic_sheet = None
    if lang.split("-")[0].lower() in ("hi", "ml"):
        indic_im = Image.new("RGB", (1080, 420), "#181C26")
        di = ImageDraw.Draw(indic_im)
        f_ind = load_font(54, language=lang)
        sample_line = approved_scenes[0][:56] if approved_scenes else ""
        di.text((540, 150), sample_line, font=f_ind, fill="#FFFFFF", anchor="mm")
        di.text((540, 270), report.get("title", "")[:56], font=f_ind, fill="#FFD23F", anchor="mm")
        indic_path = job_dir / "indic-shaping-check.jpg"
        indic_im.save(indic_path, quality=90)
        indic_sheet = indic_path.name

    master_sheet = _build_qa_master_sheet(job_dir, indic_sheet=indic_sheet)

    qa_out = {
        "passed": len(failures) == 0,
        "failures": failures,
        "aspect_ratio": f"{w}x{h}",
        "duration_seconds": round(dur, 3),
        "audio": f"{a_stream['sample_rate']} Hz {a_stream['channels']}ch",
        "integrated_lufs": lufs,
        "true_peak_dbtp": true_peak,
        "pauses": pauses,
        "frame0_mean_luma": round(f0_luma, 2),
        "video_sha256": hashlib.sha256(video.read_bytes()).hexdigest(),
        "script_sha256": hashlib.sha256((job_dir / "reviewed-scripts.json").read_bytes()).hexdigest(),
        "sheets": {
            "qa_master_sheet": master_sheet,
            "scene_review": "scene-review.jpg",
            "caption_review": "caption-review.jpg" if mids else None,
            "timing_review": "timing-review.jpg",
            "safezone_check": "safezone-check.jpg",
            "indic_shaping_check": indic_sheet,
        },
    }
    (job_dir / "qa-technical.json").write_text(json.dumps(qa_out, ensure_ascii=False, indent=2), "utf-8")
    return qa_out


def _build_qa_master_sheet(job_dir: Path, indic_sheet: str | None = None) -> str:
    """Combines cover/thumb, safezone, scene progression, and caption checks into one 1440px JPEG."""
    canvas_w = 1440
    pad = 16
    hdr_h = 28
    col_w = (canvas_w - 3 * pad) // 2
    full_w = canvas_w - 2 * pad

    def _fit(path: Path, max_w: int, max_h: int) -> Image.Image | None:
        if not path.exists():
            return None
        im = Image.open(path).convert("RGB")
        scale = min(max_w / max(1, im.width), max_h / max(1, im.height))
        nw = max(1, int(round(im.width * scale)))
        nh = max(1, int(round(im.height * scale)))
        return im.resize((nw, nh), Image.LANCZOS)

    thumb_cand = job_dir / "publishing" / "thumb-check.jpg"
    if not thumb_cand.exists():
        thumb_cand = job_dir / "publishing" / "thumb-ab-check.jpg"

    thumb_im = _fit(thumb_cand, col_w, 560)
    safe_im = _fit(job_dir / "safezone-check.jpg", col_w, 560)
    scene_im = _fit(job_dir / "scene-review.jpg", full_w, 560)
    cap_im = _fit(job_dir / "caption-review.jpg", full_w, 420)
    ind_im = _fit(job_dir / indic_sheet, full_w, 360) if indic_sheet else None

    top_row_h = max(
        (thumb_im.height if thumb_im else 0),
        (safe_im.height if safe_im else 0),
    )
    rows: list[tuple[str, Image.Image | None]] = [
        ("SCENE PROGRESSION", scene_im),
        ("CAPTION LEGIBILITY", cap_im),
        ("INDIC SHAPING", ind_im),
    ]
    total_h = pad
    if top_row_h > 0:
        total_h += hdr_h + top_row_h + pad
    for _, im in rows:
        if im is not None:
            total_h += hdr_h + im.height + pad
    total_h = max(120, total_h)

    master = Image.new("RGB", (canvas_w, total_h), "#0F141E")
    draw = ImageDraw.Draw(master)
    lbl_font = load_font(18, language="en", preset="editorial_clean", role="caption")
    y = pad

    if top_row_h > 0:
        if thumb_im is not None:
            draw.text((pad, y), "COVER / THUMB CHECK", font=lbl_font, fill="#FFD23F")
            tx = pad + (col_w - thumb_im.width) // 2
            master.paste(thumb_im, (tx, y + hdr_h))
        if safe_im is not None:
            rx_col = 2 * pad + col_w
            draw.text((rx_col, y), "SAFE-ZONE CHECK", font=lbl_font, fill="#2EDC82")
            sx = rx_col + (col_w - safe_im.width) // 2
            master.paste(safe_im, (sx, y + hdr_h))
        y += hdr_h + top_row_h + pad

    for title, im in rows:
        if im is not None:
            draw.text((pad, y), title, font=lbl_font, fill="#9ED8FF")
            ix = pad + (full_w - im.width) // 2
            master.paste(im, (ix, y + hdr_h))
            y += hdr_h + im.height + pad

    out_path = job_dir / "qa-master-sheet.jpg"
    master.save(out_path, quality=82)
    return out_path.name


def build_batch_qa_sheet(job_dirs: list[Path], out_path: Path) -> Path:
    """Combines cover/safezone/scenes/captions + telemetry for multiple jobs into one 1280px batch QA JPEG."""
    canvas_w = 1280
    pad = 14
    hdr_h = 34
    media_h = 276

    def _fit_box(path: Path | None, max_w: int, max_h: int) -> Image.Image | None:
        if path is None or not path.exists():
            return None
        with Image.open(path) as raw:
            im = raw.convert("RGB")
        scale = min(max_w / max(1, im.width), max_h / max(1, im.height))
        nw = max(1, int(round(im.width * scale)))
        nh = max(1, int(round(im.height * scale)))
        return im.resize((nw, nh), Image.LANCZOS)

    row_blocks: list[dict[str, Any]] = []
    for jd in job_dirs:
        qa_p = jd / "qa-technical.json"
        rep_p = jd / "render-report.json"
        qa = json.loads(qa_p.read_text("utf-8")) if qa_p.exists() else {}
        rep = json.loads(rep_p.read_text("utf-8")) if rep_p.exists() else {}

        pub = jd / "publishing"
        cov: Path | None = pub / "thumb-check.jpg"
        if cov is not None and not cov.exists():
            cov = pub / "thumb-ab-check.jpg"
        if cov is not None and not cov.exists():
            cov_cands = sorted(pub.glob("cover-*.png")) + sorted(pub.glob("thumb-*.png"))
            cov = cov_cands[0] if cov_cands else None

        cover_im = _fit_box(cov, 250, media_h)
        safe_im = _fit_box(jd / "safezone-check.jpg", 170, media_h)
        scene_im = _fit_box(jd / "scene-review.jpg", 420, media_h)
        ind_rel = (qa.get("sheets") or {}).get("indic_shaping_check")
        cap_im = _fit_box(jd / "caption-review.jpg", 370, 178 if ind_rel else media_h)
        ind_im = _fit_box(jd / ind_rel, 370, 88) if ind_rel else None

        row_blocks.append(
            {
                "job_id": rep.get("job_id") or jd.name,
                "slug": rep.get("channel_slug") or "?",
                "style": rep.get("style") or "",
                "passed": bool(qa.get("passed")),
                "dur": qa.get("duration_seconds", rep.get("duration_seconds", 0)),
                "lufs": qa.get("integrated_lufs"),
                "peak": qa.get("true_peak_dbtp"),
                "cover": cover_im,
                "safe": safe_im,
                "scene": scene_im,
                "cap": cap_im,
                "ind": ind_im,
            }
        )

    row_h = hdr_h + media_h + pad
    total_h = max(140, pad + len(row_blocks) * row_h + 6)
    sheet = Image.new("RGB", (canvas_w, total_h), "#0C1018")
    draw = ImageDraw.Draw(sheet)
    lbl_font = load_font(18, language="en", preset="editorial_clean", role="heading")
    sub_font = load_font(15, language="en", preset="editorial_clean", role="caption")

    y = pad
    for blk in row_blocks:
        status_txt = "PASS" if blk["passed"] else "FAIL"
        status_col = "#2EDC82" if blk["passed"] else "#EB4C42"
        lufs_s = f"{blk['lufs']:.1f} LUFS" if isinstance(blk["lufs"], (int, float)) else "? LUFS"
        pk_s = f"{blk['peak']:.1f} dBTP" if isinstance(blk["peak"], (int, float)) else ""
        hdr = f"[{status_txt}] {blk['slug']} | {blk['job_id']} | {blk['dur']}s | {lufs_s} {pk_s} | {blk['style']}"
        draw.rectangle((pad, y, canvas_w - pad, y + hdr_h - 4), fill="#161C28")
        draw.text((pad + 10, y + 6), hdr, font=lbl_font, fill=status_col)

        ry = y + hdr_h
        col_specs = [
            (pad, 250, blk["cover"], "COVER"),
            (pad + 260, 170, blk["safe"], "SAFEZONE"),
            (pad + 440, 420, blk["scene"], "SCENES"),
        ]
        for cx, cw_max, im, cap_lbl in col_specs:
            draw.rectangle((cx, ry, cx + cw_max, ry + media_h), fill="#121722")
            if im is not None:
                sheet.paste(im, (cx + (cw_max - im.width) // 2, ry + (media_h - im.height) // 2))
            draw.text((cx + 6, ry + 4), cap_lbl, font=sub_font, fill="#8FB8DE")

        # Rightmost column: captions + optional Indic shaping strip
        rx = pad + 870
        rw_max = canvas_w - pad - rx
        draw.rectangle((rx, ry, rx + rw_max, ry + media_h), fill="#121722")
        if blk["cap"] is not None:
            sheet.paste(blk["cap"], (rx + (rw_max - blk["cap"].width) // 2, ry + 22))
        draw.text((rx + 6, ry + 4), "CAPTIONS", font=sub_font, fill="#FFD23F")
        if blk["ind"] is not None:
            iy = ry + media_h - blk["ind"].height - 4
            sheet.paste(blk["ind"], (rx + (rw_max - blk["ind"].width) // 2, iy))

        y += row_h

    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path, quality=84)
    return out_path
