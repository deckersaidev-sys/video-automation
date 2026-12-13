from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Literal

import cairo
import numpy as np

from .camera_lighting import ease_in_out_cubic, ease_out_back

HookPreset = Literal["instant_action_punch", "question_banner", "split_ab_tease", "mystery_meter"]


@dataclass
class CalloutSpec:
    scene: int
    trigger_word: str | int
    big_text: str
    small_text: str
    target_number: int | None = None
    bar_compare: tuple[str, float, str, float] | None = None  # e.g. ("Ant", 50.0, "Human", 1.0)
    start_s: float = 0.0
    end_s: float = 0.0


@dataclass
class ChapterCardSpec:
    index: int
    title: str
    start_s: float
    duration_s: float = 2.4


def _surface_to_rgba(surface: cairo.ImageSurface) -> np.ndarray:
    buf = np.frombuffer(surface.get_data(), dtype=np.uint8).reshape((surface.get_height(), surface.get_width(), 4))
    # Cairo ARGB32 (little-endian BGRA) -> RGBA
    rgba = buf[..., [2, 1, 0, 3]].copy()
    return rgba


def _rounded_rect(ctx: cairo.Context, x: float, y: float, w: float, h: float, r: float) -> None:
    r = min(r, w / 2, h / 2)
    ctx.new_sub_path()
    ctx.arc(x + w - r, y + r, r, -math.pi / 2, 0)
    ctx.arc(x + w - r, y + h - r, r, 0, math.pi / 2)
    ctx.arc(x + r, y + h - r, r, math.pi / 2, math.pi)
    ctx.arc(x + r, y + r, r, math.pi, 3 * math.pi / 2)
    ctx.close_path()


def composite_rgba(frame_rgb: np.ndarray, overlay_rgba: np.ndarray) -> np.ndarray:
    a_chan = overlay_rgba[..., 3]
    ys, xs = np.nonzero(a_chan > 2)
    if len(ys) == 0:
        return frame_rgb
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    x0, x1 = int(xs.min()), int(xs.max()) + 1
    alpha = (a_chan[y0:y1, x0:x1, None].astype(np.float32)) / 255.0
    fg = overlay_rgba[y0:y1, x0:x1, :3].astype(np.float32)
    bg = frame_rgb[y0:y1, x0:x1].astype(np.float32)
    frame_rgb[y0:y1, x0:x1] = np.clip(bg * (1.0 - alpha) + fg, 0, 255).astype(np.uint8)
    return frame_rgb


def render_hook_overlay(
    width: int,
    height: int,
    t_s: float,
    preset: HookPreset,
    hook_text: str,
    accent_rgb: tuple[float, float, float] = (1.0, 0.77, 0.25),
) -> np.ndarray | None:
    """
    0.0s - 2.2s Hook Catch Engine using PyCairo vector shapes.
    Designed to preserve safe zones & maximize stayed-to-watch retention.
    """
    if t_s > 2.35 or preset == "mystery_meter":
        return None

    surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, width, height)
    ctx = cairo.Context(surface)
    fade_out = 1.0 if t_s < 1.85 else max(0.0, 1.0 - (t_s - 1.85) / 0.5)
    entry = ease_out_back(min(1.0, t_s / 0.28))

    is_vertical = height > width
    safe_w = int(width * 0.76)

    if preset == "instant_action_punch":
        # Animated focus brackets around main subject center
        cx, cy = width * 0.5, height * 0.44
        box = min(width, height) * (0.48 - 0.05 * math.sin(t_s * 5.0))
        bx, by = cx - box / 2, cy - box / 2
        arm = box * 0.16
        ctx.set_line_width(6.0)
        ctx.set_source_rgba(accent_rgb[0], accent_rgb[1], accent_rgb[2], 0.85 * fade_out)
        for sx, sy, dx, dy in [
            (bx, by, 1, 1),
            (bx + box, by, -1, 1),
            (bx, by + box, 1, -1),
            (bx + box, by + box, -1, -1),
        ]:
            ctx.move_to(sx + dx * arm, sy)
            ctx.line_to(sx, sy)
            ctx.line_to(sx, sy + dy * arm)
            ctx.stroke()

    elif preset == "question_banner":
        bw = safe_w * min(1.0, 0.85 + 0.15 * entry)
        bh = 132 if is_vertical else 108
        bx = (width - bw) / 2
        by = (260 if is_vertical else 95) - (1.0 - entry) * 40
        _rounded_rect(ctx, bx, by, bw, bh, 22)
        ctx.set_source_rgba(0.07, 0.09, 0.13, 0.84 * fade_out)
        ctx.fill_preserve()
        ctx.set_line_width(4.0)
        ctx.set_source_rgba(accent_rgb[0], accent_rgb[1], accent_rgb[2], 0.95 * fade_out)
        ctx.stroke()

        # Accent pulse bar on left edge
        _rounded_rect(ctx, bx + 12, by + 18, 10, bh - 36, 5)
        ctx.set_source_rgba(accent_rgb[0], accent_rgb[1], accent_rgb[2], fade_out)
        ctx.fill()

    elif preset == "split_ab_tease":
        # Sleek animated divider + A vs B badges
        div_x = width * 0.5
        top_y = 220 if is_vertical else 110
        bot_y = height - (420 if is_vertical else 180)
        cur_y = top_y + (bot_y - top_y) * ease_in_out_cubic(min(1.0, t_s / 0.35))
        ctx.set_line_width(5.0)
        ctx.set_source_rgba(1.0, 1.0, 1.0, 0.85 * fade_out)
        ctx.move_to(div_x, top_y)
        ctx.line_to(div_x, cur_y)
        ctx.stroke()

        # Center VS pill
        cy = (top_y + bot_y) * 0.45
        ctx.arc(div_x, cy, 40 * min(1.0, entry), 0, 2 * math.pi)
        ctx.set_source_rgba(accent_rgb[0], accent_rgb[1], accent_rgb[2], 0.95 * fade_out)
        ctx.fill()

    return _surface_to_rgba(surface)


def render_progress_bar(
    width: int,
    height: int,
    progress: float,
    accent_rgb: tuple[float, float, float] = (1.0, 0.77, 0.25),
) -> np.ndarray:
    """Continuous 0->100% progress bar positioned safely below the platform top HUD."""
    surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, width, height)
    ctx = cairo.Context(surface)
    is_vertical = height > width
    margin = 56 if is_vertical else 96
    bw = width - margin * 2
    bh = 8
    by = 166 if is_vertical else 18

    _rounded_rect(ctx, margin, by, bw, bh, 4)
    ctx.set_source_rgba(0.08, 0.11, 0.16, 0.55)
    ctx.fill()

    fill_p = min(1.0, max(0.0, progress))
    fill_w = bw * fill_p
    if fill_w >= 6.0:
        _rounded_rect(ctx, margin, by, fill_w, bh, 4)
        ctx.set_source_rgba(accent_rgb[0], accent_rgb[1], accent_rgb[2], 0.94)
        ctx.fill()

    return _surface_to_rgba(surface)


def draw_progress_bar_inplace(
    frame_rgb: np.ndarray,
    progress: float,
    accent_rgb: tuple[float, float, float] = (1.0, 0.77, 0.25),
) -> np.ndarray:
    """Fast in-place progress bar operating only on the 8px ROI (~0.1ms/frame vs 36ms PyCairo)."""
    h, w = frame_rgb.shape[:2]
    is_vertical = h > w
    margin = 56 if is_vertical else 96
    bw = max(16, w - margin * 2)
    bh = 8
    by = 166 if is_vertical else 18
    x0, x1 = margin, min(w, margin + bw)
    y0, y1 = by, min(h, by + bh)
    if x1 <= x0 or y1 <= y0:
        return frame_rgb

    roi = frame_rgb[y0:y1, x0:x1]
    # Translucent dark track (0.55 alpha over (20, 28, 41))
    roi_f = roi.astype(np.float32)
    track = np.array([20.4, 28.05, 40.8], dtype=np.float32)
    roi_f = roi_f * 0.45 + track * 0.55

    fill_p = min(1.0, max(0.0, progress))
    fill_w = int(round((x1 - x0) * fill_p))
    if fill_w >= 6:
        acc = np.array(
            [accent_rgb[0] * 255.0, accent_rgb[1] * 255.0, accent_rgb[2] * 255.0],
            dtype=np.float32,
        )
        # Blend accent at 0.94 alpha inside fill region, softening outer 1px corners
        fill_slice = roi_f[:, :fill_w]
        roi_f[:, :fill_w] = fill_slice * 0.06 + acc * 0.94
        if fill_w >= 8 and (y1 - y0) >= 6:
            # Corner anti-alias softening (2x1 corner pixels stay partially blended track)
            for cy in (0, (y1 - y0) - 1):
                for cx in (0, fill_w - 1):
                    roi_f[cy, cx] = fill_slice[cy, cx] * 0.45 + acc * 0.55

    frame_rgb[y0:y1, x0:x1] = np.clip(roi_f, 0, 255).astype(np.uint8)
    return frame_rgb


def render_comparison_bars(
    width: int,
    height: int,
    progress: float,
    alpha: float,
    label_a: str,
    val_a: float,
    label_b: str,
    val_b: float,
    accent_rgb: tuple[float, float, float] = (1.0, 0.77, 0.25),
) -> np.ndarray:
    """Renders crisp animated horizontal comparison bars via PyCairo at phone-legible scale."""
    surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, width, height)
    ctx = cairo.Context(surface)
    is_vertical = height > width
    box_w = width * (0.84 if is_vertical else 0.56)
    box_h = 268 if is_vertical else 220
    bx = (width - box_w) / 2
    by = 650 if is_vertical else 500

    _rounded_rect(ctx, bx, by, box_w, box_h, 22)
    ctx.set_source_rgba(0.06, 0.08, 0.12, 0.86 * alpha)
    ctx.fill()

    max_v = max(val_a, val_b, 1e-6)
    p = ease_in_out_cubic(progress)
    bar_max_w = box_w - 64
    font_sz = 50 if is_vertical else 38
    row_step = 112 if is_vertical else 90
    ry0 = by + (64 if is_vertical else 54)
    bar_h = 28

    for row, (lbl, val, col) in enumerate(
        [(label_a, val_a, accent_rgb), (label_b, val_b, (0.55, 0.78, 0.95))]
    ):
        ry = ry0 + row * row_step
        ctx.select_font_face("Sans", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
        ctx.set_font_size(font_sz)
        ctx.set_source_rgba(0.96, 0.97, 0.99, alpha)
        ctx.move_to(bx + 32, ry)
        ctx.show_text(f"{lbl}: {val * p:.0f}")

        bar_y = ry + (16 if is_vertical else 14)
        _rounded_rect(ctx, bx + 32, bar_y, bar_max_w, bar_h, 12)
        ctx.set_source_rgba(1.0, 1.0, 1.0, 0.16 * alpha)
        ctx.fill()

        fill_w = max(16.0, bar_max_w * (val / max_v) * p)
        _rounded_rect(ctx, bx + 32, bar_y, fill_w, bar_h, 12)
        ctx.set_source_rgba(col[0], col[1], col[2], alpha)
        ctx.fill()

    return _surface_to_rgba(surface)


def render_chapter_card(
    width: int,
    height: int,
    chapter_index: int,
    title: str,
    progress: float,
    accent_rgb: tuple[float, float, float] = (1.0, 0.77, 0.25),
) -> np.ndarray:
    """16:9 Long-Form animated lower-left/center chapter title card."""
    surface = cairo.ImageSurface(cairo.FORMAT_ARGB32, width, height)
    ctx = cairo.Context(surface)
    if progress <= 0 or progress >= 1:
        return _surface_to_rgba(surface)

    fade = min(1.0, progress / 0.18, (1.0 - progress) / 0.22)
    slide = ease_out_back(min(1.0, progress / 0.25))

    bx = 110 - (1.0 - slide) * 60
    by = height - 250
    bw = min(width - 220, max(540, 220 + len(title) * 24))
    bh = 128

    _rounded_rect(ctx, bx, by, bw, bh, 16)
    ctx.set_source_rgba(0.07, 0.09, 0.13, 0.88 * fade)
    ctx.fill()

    _rounded_rect(ctx, bx, by, 12, bh, 6)
    ctx.set_source_rgba(accent_rgb[0], accent_rgb[1], accent_rgb[2], fade)
    ctx.fill()

    ctx.select_font_face("Sans", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
    ctx.set_font_size(24)
    ctx.set_source_rgba(accent_rgb[0], accent_rgb[1], accent_rgb[2], fade)
    ctx.move_to(bx + 36, by + 44)
    ctx.show_text(f"CHAPTER {chapter_index:02d}")

    ctx.set_font_size(40)
    ctx.set_source_rgba(0.98, 0.98, 0.99, fade)
    ctx.move_to(bx + 36, by + 96)
    ctx.show_text(title[:48])
    return _surface_to_rgba(surface)
