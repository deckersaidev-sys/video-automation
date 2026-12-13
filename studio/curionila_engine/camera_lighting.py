from __future__ import annotations

import math
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

import cv2
import numpy as np

TransitionKind = Literal["hard_cut", "crossfade", "whip_pan", "light_leak", "zoom_punch_cut"]


def ease_in_out_cubic(x: float) -> float:
    x = min(1.0, max(0.0, x))
    return 4 * x * x * x if x < 0.5 else 1 - ((-2 * x + 2) ** 3) / 2


def ease_out_back(x: float) -> float:
    x = min(1.0, max(0.0, x))
    c1 = 1.70158
    c3 = c1 + 1
    return 1 + c3 * ((x - 1) ** 3) + c1 * ((x - 1) ** 2)


@dataclass
class ShotBeat:
    at_s: float
    zoom_delta: float = 0.10
    cx_offset: float = 0.0
    cy_offset: float = 0.0
    angle_deg: float = 0.0


@dataclass
class ShotSpec:
    image_key: str
    start_s: float
    end_s: float
    z0: float = 1.06
    z1: float = 1.18
    c0: tuple[float, float] = (0.5, 0.5)
    c1: tuple[float, float] = (0.5, 0.45)
    transition: TransitionKind = "whip_pan"
    parallax: float = 0.03
    handheld_amp: float = 0.004
    lut: str | None = None
    particle_vy: float = -10.0
    beats: list[ShotBeat] = field(default_factory=list)


def _build_lut_tables() -> dict[str, np.ndarray]:
    x = np.arange(256, dtype=np.float32)
    tables: dict[str, np.ndarray] = {}

    def make(r, g, b):
        lut = np.zeros((1, 256, 3), dtype=np.uint8)
        lut[0, :, 0] = np.clip(r, 0, 255).astype(np.uint8)
        lut[0, :, 1] = np.clip(g, 0, 255).astype(np.uint8)
        lut[0, :, 2] = np.clip(b, 0, 255).astype(np.uint8)
        return lut

    tables["mystery_cool"] = make(x * 0.90, x * 0.98, x * 1.10 + 6)
    tables["payoff_gold"] = make(x * 1.07 + 4, x * 1.03 + 2, x * 0.94)
    tables["playful_warm"] = make(x * 1.06 + 5, x * 1.03 + 3, x * 0.98)
    tables["noir_slate"] = make((x - 128.0) * 1.12 + 120.0, (x - 128.0) * 1.12 + 122.0, (x - 128.0) * 1.12 + 130.0)
    tables["editorial_clean"] = make((x - 128.0) * 1.06 + 129.0, (x - 128.0) * 1.06 + 129.0, (x - 128.0) * 1.06 + 129.0)
    return tables


_LUT_TABLES = _build_lut_tables()


class CameraRigCache:
    """Fast OpenCV C++-accelerated camera rig, parallax masks, rays, vignette, and particle cache."""

    def __init__(self, art_dir: Path, width: int, height: int, lut_name: str = "payoff_gold"):
        self.art_dir = art_dir
        self.w = width
        self.h = height
        self.lut_name = lut_name
        self._sources: dict[str, np.ndarray] = {}
        self._bg_sources: dict[str, np.ndarray] = {}

        vig_f = self._build_vignette()
        self.vig_fg_w = np.clip(1.0 - vig_f * 0.30, 0.0, 1.0).astype(np.float32)
        self.vig_bg_w = np.clip(vig_f * 0.30, 0.0, 1.0).astype(np.float32)
        fg_u8 = np.clip(self.vig_fg_w * 255.0, 0, 255).astype(np.uint8)
        self.vig_fg_u8 = cv2.cvtColor(fg_u8, cv2.COLOR_GRAY2RGB)
        self.vig_bg_u8 = cv2.cvtColor((255 - fg_u8).astype(np.uint8), cv2.COLOR_GRAY2RGB)
        self.vig_dark_scale = np.clip(1.0 - vig_f * 0.62, 0.35, 1.0).astype(np.float32)
        # Precomputed uint8 vignette attenuation (255 = full bright, ~140 = outer edge)
        self.vig_u8_full = cv2.cvtColor(np.clip(self.vig_dark_scale * 255.0, 0, 255).astype(np.uint8), cv2.COLOR_GRAY2RGB)
        self.vig_u8_hook = cv2.cvtColor(
            np.clip((1.0 - vig_f * 0.28) * 255.0, 0, 255).astype(np.uint8), cv2.COLOR_GRAY2RGB
        )

        self.rays_u8 = self._build_rays_u8()
        self.grain_u8 = self._build_grain_u8()

        rng = np.random.default_rng(7)
        self.particles_xy = np.column_stack([rng.random(55) * width, rng.random(55) * height])
        self.particles_rad = rng.uniform(1.8, 5.0, 55)
        self.particles_spd = rng.uniform(0.4, 1.15, 55)
        self.particles_phase = rng.uniform(0, 6.28, 55)

    def _find_art(self, key: str) -> Path:
        for ext in (".png", ".jpg", ".jpeg", ".webp"):
            p = self.art_dir / f"{key}{ext}"
            if p.exists():
                return p
        p = Path(key)
        if p.exists():
            return p
        raise FileNotFoundError(f"Art image '{key}' not found in {self.art_dir}")

    def get_plate(self, key: str) -> tuple[np.ndarray, np.ndarray]:
        if key not in self._sources:
            raw = cv2.imread(str(self._find_art(key)), cv2.IMREAD_COLOR)
            if raw is None:
                raise RuntimeError(f"Failed to read art image {key}")
            rgb = cv2.cvtColor(raw, cv2.COLOR_BGR2RGB)
            sh, sw = rgb.shape[:2]
            tw, th = int(self.w * 1.28), int(self.h * 1.28)
            sc = max(tw / sw, th / sh)
            resized = cv2.resize(rgb, (math.ceil(sw * sc), math.ceil(sh * sc)), interpolation=cv2.INTER_LANCZOS4)
            y0 = (resized.shape[0] - th) // 2
            x0 = (resized.shape[1] - tw) // 2
            plate = resized[y0 : y0 + th, x0 : x0 + tw]
            self._sources[key] = plate
            self._bg_sources[key] = cv2.GaussianBlur(plate, (15, 15), 0)
        return self._sources[key], self._bg_sources[key]

    def _build_vignette(self) -> np.ndarray:
        yy, xx = np.mgrid[0 : self.h // 4, 0 : self.w // 4]
        nx = (xx - (self.w / 8)) / (self.w / 8)
        ny = (yy - (self.h / 8)) / (self.h / 8)
        dist = np.sqrt(nx * nx + ny * ny)
        alpha = np.clip((dist - 0.58) / 0.85, 0.0, 1.0) ** 1.7
        return cv2.resize(alpha.astype(np.float32), (self.w, self.h), interpolation=cv2.INTER_LINEAR)

    def _build_rays_u8(self) -> np.ndarray:
        canvas = np.zeros((self.h, self.w * 2), dtype=np.float32)
        rng = np.random.default_rng(11)
        for _ in range(9):
            x = int(rng.integers(0, self.w * 2))
            rw = int(rng.integers(45, 150))
            pts = np.array(
                [[x, 0], [x + rw, 0], [x + rw * 2 + 380, self.h], [x + rw + 240, self.h]],
                dtype=np.int32,
            )
            cv2.fillPoly(canvas, [pts], float(rng.uniform(0.08, 0.17)))
        canvas = cv2.GaussianBlur(canvas, (71, 71), 28)
        tint = np.array([255.0 * 0.55, 224.0 * 0.55, 165.0 * 0.55], dtype=np.float32)
        rgb = np.clip(canvas[..., None] * tint[None, None, :], 0, 65).astype(np.uint8)
        return rgb

    def _build_grain_u8(self) -> np.ndarray:
        rng = np.random.default_rng(99)
        small = rng.integers(0, 7, (self.h // 2, self.w // 2, 1), dtype=np.uint8)
        up = cv2.resize(small, (self.w, self.h), interpolation=cv2.INTER_NEAREST)
        return cv2.cvtColor(up, cv2.COLOR_GRAY2RGB)

    def sample_camera(self, shot: ShotSpec, t_s: float) -> np.ndarray:
        plate, bg_plate = self.get_plate(shot.image_key)
        dur = max(0.15, shot.end_s - shot.start_s + 0.25)
        p = ease_in_out_cubic(min(1.0, max(0.0, (t_s - shot.start_s) / dur)))

        punch = 0.0
        dt_shot = t_s - shot.start_s
        if 0.0 <= dt_shot < 0.24:
            punch = 0.045 * (1.0 - ease_in_out_cubic(dt_shot / 0.24))

        beat_zoom = 0.0
        beat_cx = 0.0
        beat_cy = 0.0
        beat_angle = 0.0
        active_beat: ShotBeat | None = None
        for b in shot.beats:
            if b.at_s <= t_s:
                active_beat = b
            else:
                break
        if active_beat is not None:
            beat_zoom = active_beat.zoom_delta
            beat_cx = active_beat.cx_offset
            beat_cy = active_beat.cy_offset
            beat_angle = active_beat.angle_deg
            dt_beat = t_s - active_beat.at_s
            if dt_beat < 0.14:
                punch += 0.035 * (1.0 - ease_in_out_cubic(dt_beat / 0.14))

        z = max(1.02, shot.z0 + (shot.z1 - shot.z0) * p + punch + beat_zoom)
        cx = shot.c0[0] + (shot.c1[0] - shot.c0[0]) * p + beat_cx
        cy = shot.c0[1] + (shot.c1[1] - shot.c0[1]) * p + beat_cy

        drift_x = shot.handheld_amp * math.sin(t_s * 1.45 + 0.3)
        drift_y = shot.handheld_amp * math.cos(t_s * 1.15 + 1.1)
        cx = min(0.88, max(0.12, cx + drift_x))
        cy = min(0.88, max(0.12, cy + drift_y))

        bh, bw = plate.shape[:2]
        cw, ch = bw / z, bh / z
        x0 = min(max(cx * bw - cw / 2, 0.0), bw - cw)
        y0 = min(max(cy * bh - ch / 2, 0.0), bh - ch)

        M_fg = np.array([[self.w / cw, 0, -x0 * (self.w / cw)], [0, self.h / ch, -y0 * (self.h / ch)]], dtype=np.float32)
        fg = cv2.warpAffine(plate, M_fg, (self.w, self.h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT_101)

        if shot.parallax > 0:
            z_bg = max(1.02, z - shot.parallax * (1.0 + p))
            cw_bg = max(2, min(bw, int(round(bw / z_bg))))
            ch_bg = max(2, min(bh, int(round(bh / z_bg))))
            x0_bg = min(max(int(round(cx * bw - cw_bg / 2)), 0), bw - cw_bg)
            y0_bg = min(max(int(round(cy * bh - ch_bg / 2)), 0), bh - ch_bg)
            bg = cv2.resize(
                bg_plate[y0_bg : y0_bg + ch_bg, x0_bg : x0_bg + cw_bg],
                (self.w, self.h),
                interpolation=cv2.INTER_LINEAR,
            )
            out = cv2.add(
                cv2.multiply(fg, self.vig_fg_u8, scale=1.0 / 255.0),
                cv2.multiply(bg, self.vig_bg_u8, scale=1.0 / 255.0),
            )
        else:
            out = fg

        if abs(beat_angle) > 0.05:
            R = cv2.getRotationMatrix2D((self.w / 2.0, self.h / 2.0), beat_angle, 1.0)
            out = cv2.warpAffine(out, R, (self.w, self.h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT_101)
        return out


def apply_color_lut(rgb: np.ndarray, lut_name: str) -> np.ndarray:
    lut = _LUT_TABLES.get(lut_name)
    if lut is None:
        return rgb
    return cv2.LUT(rgb, lut)


def apply_transition(img_a: np.ndarray, img_b: np.ndarray, progress: float, kind: TransitionKind) -> np.ndarray:
    if kind == "hard_cut":
        return img_b

    p = ease_in_out_cubic(progress)
    h, w = img_a.shape[:2]

    if kind == "whip_pan":
        shift = int(round(w * p))
        if shift == 0:
            return img_a
        if shift >= w:
            return img_b
        canvas = np.empty_like(img_a)
        canvas[:, : w - shift] = img_a[:, shift:]
        canvas[:, w - shift :] = img_b[:, :shift]
        blur_k = max(3, int(29 * math.sin(math.pi * p)) | 1)
        if blur_k >= 5:
            kernel = np.zeros((1, blur_k), dtype=np.float32)
            kernel[0, :] = 1.0 / blur_k
            canvas = cv2.filter2D(canvas, -1, kernel)
        return canvas

    if kind == "light_leak":
        blended = cv2.addWeighted(img_a, 1.0 - p, img_b, p, 0)
        flash = math.sin(math.pi * p) ** 1.4
        warm_val = int(round(45 * flash))
        if warm_val > 0:
            warm = np.full((1, 1, 3), [warm_val, int(warm_val * 0.85), int(warm_val * 0.5)], dtype=np.uint8)
            blended = cv2.add(blended, np.broadcast_to(warm, blended.shape))
        return blended

    if kind == "zoom_punch_cut":
        if p < 0.78:
            scale = 1.0 + 0.16 * (p / 0.78)
            cw, ch = int(w / scale), int(h / scale)
            x0, y0 = (w - cw) // 2, (h - ch) // 2
            return cv2.resize(img_a[y0 : y0 + ch, x0 : x0 + cw], (w, h), interpolation=cv2.INTER_LINEAR)
        return img_b

    return cv2.addWeighted(img_a, 1.0 - p, img_b, p, 0)


def _scaled_buffers(cache: CameraRigCache, vignette_strength: float, grain_boost: float):
    """Return (vig_hook, vig_full, grain) scaled for a theme, cached on the rig."""
    store = cache.__dict__.setdefault("_theme_buffers", {})
    key = (round(vignette_strength, 3), round(grain_boost, 3))
    if key not in store:
        def _vig(v: np.ndarray) -> np.ndarray:
            if abs(vignette_strength - 1.0) < 1e-3:
                return v
            dark = (255.0 - v.astype(np.float32)) * vignette_strength
            return np.clip(255.0 - dark, 0, 255).astype(np.uint8)

        grain = cache.grain_u8
        if abs(grain_boost - 1.0) >= 1e-3:
            grain = np.clip(cache.grain_u8.astype(np.float32) * grain_boost, 0, 255).astype(np.uint8)
        store[key] = (_vig(cache.vig_u8_hook), _vig(cache.vig_u8_full), grain)
    return store[key]


def apply_atmosphere(
    rgb: np.ndarray,
    cache: CameraRigCache,
    t_s: float,
    dt: float,
    lut_name: str,
    particle_vy: float = -10.0,
    *,
    use_rays: bool = True,
    use_particles: bool = True,
    particle_rgb: tuple[int, int, int] = (255, 236, 200),
    particle_count: int | None = None,
    grain_boost: float = 1.0,
    vignette_strength: float = 1.0,
) -> np.ndarray:
    # 1. C++ LUT (<2ms)
    out = apply_color_lut(rgb, lut_name)

    # 2. C++ Volumetric rays sweep
    if use_rays:
        off = int((t_s * 24) % cache.w)
        out = cv2.add(out, cache.rays_u8[:, off : off + cache.w])

    # 3. Fast bokeh particles directly onto uint8 buffer
    cache.particles_xy[:, 1] = (cache.particles_xy[:, 1] + particle_vy * dt * cache.particles_spd) % cache.h
    cache.particles_xy[:, 0] = (cache.particles_xy[:, 0] + 6.0 * dt * np.sin(t_s * 0.7 + cache.particles_phase)) % cache.w
    n_particles = len(cache.particles_xy) if particle_count is None else max(0, min(int(particle_count), len(cache.particles_xy)))
    if not use_particles:
        n_particles = 0
    color = tuple(int(c) for c in particle_rgb)
    for idx in range(n_particles):
        px = int(cache.particles_xy[idx, 0])
        py = int(cache.particles_xy[idx, 1])
        rad = max(1, int(round(cache.particles_rad[idx])))
        intensity = int(46 * cache.particles_spd[idx] * (0.6 + 0.4 * math.sin(t_s * 2.1 + cache.particles_phase[idx])))
        if intensity > 4:
            cv2.circle(out, (px, py), rad, color, 1 if rad <= 2 else -1, lineType=cv2.LINE_AA)

    # 4. C++ integer vignette & subtle grain (theme-scaled)
    vig_hook, vig_full, grain = _scaled_buffers(cache, vignette_strength, grain_boost)
    vig_u8 = vig_hook if t_s < 0.5 else vig_full
    out = cv2.multiply(out, vig_u8, scale=1.0 / 255.0)
    out = cv2.add(out, grain)
    return out
