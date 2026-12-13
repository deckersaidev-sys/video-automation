"""Per-channel visual + audio themes.

Every CurioNila channel has a ``style_archetype`` in ``config/channels.json``.
This module maps each archetype to a concrete render theme (caption panel
style, accent colour, atmosphere, pacing beats, default transition, music
mood and art-prompt direction) so that the shared renderer produces a
visibly different look per channel without per-job configuration.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any

CAPTION_STYLES = (
    "glass_pill",
    "comic_outline",
    "noir_bar",
    "editorial_minimal",
    "tech_frame",
    "warm_storybook",
)

RGB = tuple[int, int, int]
RGBA = tuple[int, int, int, int]


@dataclass(frozen=True)
class ChannelTheme:
    archetype: str
    caption_style: str
    accent_rgb: RGB
    panel_rgba: RGBA = (10, 14, 22, 205)
    panel_border_rgba: RGBA = (0, 0, 0, 0)
    panel_radius: int = 20
    stroke_fill_rgb: RGB = (8, 10, 16)
    use_rays: bool = True
    use_particles: bool = True
    particle_rgb: RGB = (255, 240, 200)
    particle_count: int = 24
    grain_boost: float = 1.0
    vignette_strength: float = 1.0
    auto_beat_interval_s: float = 2.4
    beat_zoom_step: float = 0.10
    beat_angle_deg: float = 0.6
    handheld_amp: float = 1.0
    default_transition: str = "crossfade"
    progress_bar_default: str = "full"
    music_mood: str = "curiosity_pulse"
    art_prompt_direction: str = ""

    def to_report(self) -> dict[str, Any]:
        d = asdict(self)
        d.pop("art_prompt_direction", None)
        return d


CHANNEL_THEMES: dict[str, ChannelTheme] = {
    "cinematic-painterly": ChannelTheme(
        archetype="cinematic-painterly",
        caption_style="glass_pill",
        accent_rgb=(255, 202, 82),
        particle_rgb=(255, 226, 170),
        particle_count=30,
        auto_beat_interval_s=2.4,
        default_transition="zoom_punch_cut",
        music_mood="curiosity_pulse",
        art_prompt_direction="cinematic painterly matte painting, golden rim light, rich depth",
    ),
    "warm-pet-comic": ChannelTheme(
        archetype="warm-pet-comic",
        caption_style="comic_outline",
        accent_rgb=(255, 218, 72),
        panel_rgba=(0, 0, 0, 0),
        use_rays=True,
        particle_rgb=(255, 236, 196),
        particle_count=22,
        vignette_strength=0.45,
        auto_beat_interval_s=2.1,
        beat_angle_deg=1.0,
        handheld_amp=1.15,
        default_transition="hard_cut",
        music_mood="pets_playful",
        art_prompt_direction="warm comic illustration of pets, soft outlines, cosy pastel light",
    ),
    "vibrant-tropical-flat": ChannelTheme(
        archetype="vibrant-tropical-flat",
        caption_style="comic_outline",
        accent_rgb=(255, 214, 58),
        panel_rgba=(0, 0, 0, 0),
        stroke_fill_rgb=(8, 28, 36),
        use_particles=False,
        particle_count=0,
        vignette_strength=0.40,
        auto_beat_interval_s=2.1,
        beat_angle_deg=0.9,
        handheld_amp=1.1,
        default_transition="whip_pan",
        music_mood="tropical_pulse",
        art_prompt_direction="vibrant flat tropical vector art, saturated greens and yellows, bold shapes",
    ),
    "noir-documentary": ChannelTheme(
        archetype="noir-documentary",
        caption_style="noir_bar",
        accent_rgb=(235, 76, 66),
        panel_rgba=(10, 12, 16, 232),
        panel_border_rgba=(235, 76, 66, 255),
        panel_radius=0,
        use_rays=False,
        use_particles=False,
        particle_count=0,
        grain_boost=2.2,
        vignette_strength=1.18,
        auto_beat_interval_s=2.8,
        beat_zoom_step=0.08,
        beat_angle_deg=0.0,
        handheld_amp=0.6,
        default_transition="hard_cut",
        music_mood="noir_casos",
        art_prompt_direction="noir documentary still, desaturated slate, hard side light, case-file texture",
    ),
    "stylized-3d-mechanisms": ChannelTheme(
        archetype="stylized-3d-mechanisms",
        caption_style="tech_frame",
        accent_rgb=(82, 226, 250),
        panel_rgba=(8, 18, 28, 215),
        panel_border_rgba=(82, 226, 250, 200),
        panel_radius=14,
        use_rays=False,
        particle_rgb=(170, 236, 255),
        particle_count=16,
        auto_beat_interval_s=2.3,
        beat_angle_deg=0.0,
        handheld_amp=0.7,
        default_transition="zoom_punch_cut",
        music_mood="curiosity_pulse",
        art_prompt_direction="stylized 3D cutaway mechanism render, clean studio light, cyan accents",
    ),
    "ink-wisdom-fable": ChannelTheme(
        archetype="ink-wisdom-fable",
        caption_style="warm_storybook",
        accent_rgb=(250, 212, 120),
        panel_rgba=(26, 20, 14, 178),
        panel_border_rgba=(250, 212, 120, 190),
        panel_radius=10,
        stroke_fill_rgb=(20, 14, 8),
        particle_rgb=(255, 232, 186),
        particle_count=20,
        grain_boost=1.2,
        auto_beat_interval_s=3.8,
        beat_zoom_step=0.05,
        beat_angle_deg=0.3,
        handheld_amp=0.5,
        default_transition="light_leak",
        music_mood="calm_nilo",
        art_prompt_direction="sumi-e ink and wash fable illustration, parchment texture, calm gold light",
    ),
    "3d-world-2d-stickman": ChannelTheme(
        archetype="3d-world-2d-stickman",
        caption_style="comic_outline",
        accent_rgb=(255, 208, 48),
        panel_rgba=(0, 0, 0, 0),
        use_rays=False,
        use_particles=False,
        particle_count=0,
        auto_beat_interval_s=2.0,
        beat_zoom_step=0.15,
        beat_angle_deg=1.1,
        handheld_amp=1.2,
        default_transition="hard_cut",
        music_mood="comic_bounce",
        art_prompt_direction="2D stickman character inside a soft 3D world, bold black linework, playful",
    ),
    "voxel-3d-micro-explainers": ChannelTheme(
        archetype="voxel-3d-micro-explainers",
        caption_style="tech_frame",
        accent_rgb=(92, 224, 246),
        panel_rgba=(10, 14, 22, 205),
        panel_border_rgba=(92, 224, 246, 180),
        panel_radius=14,
        particle_rgb=(200, 240, 255),
        particle_count=26,
        auto_beat_interval_s=2.3,
        default_transition="hard_cut",
        music_mood="curiosity_pulse",
        art_prompt_direction="voxel 3D diorama, chunky cubes, soft global illumination, cyan rim light",
    ),
    "editorial-motion-docs": ChannelTheme(
        archetype="editorial-motion-docs",
        caption_style="editorial_minimal",
        accent_rgb=(255, 196, 72),
        panel_rgba=(10, 12, 18, 138),
        panel_radius=8,
        use_rays=False,
        use_particles=False,
        particle_count=0,
        grain_boost=0.3,
        vignette_strength=0.7,
        auto_beat_interval_s=0.0,
        beat_angle_deg=0.0,
        handheld_amp=0.4,
        default_transition="crossfade",
        progress_bar_default="none",
        music_mood="editorial_doc",
        art_prompt_direction="clean editorial motion-design frame, flat infographic layers, amber highlights",
    ),
    "longform-3d-mini-docs": ChannelTheme(
        archetype="longform-3d-mini-docs",
        caption_style="editorial_minimal",
        accent_rgb=(110, 220, 248),
        panel_rgba=(10, 12, 18, 138),
        panel_radius=8,
        use_rays=True,
        particle_rgb=(190, 236, 255),
        particle_count=18,
        auto_beat_interval_s=0.0,
        beat_angle_deg=0.0,
        handheld_amp=0.6,
        default_transition="light_leak",
        progress_bar_default="none",
        music_mood="editorial_doc",
        art_prompt_direction="cinematic 3D mini-documentary render, volumetric light, cool teal palette",
    ),
    "devanagari-folk-pop": ChannelTheme(
        archetype="devanagari-folk-pop",
        caption_style="warm_storybook",
        accent_rgb=(255, 190, 56),
        panel_rgba=(22, 14, 38, 205),
        panel_border_rgba=(255, 190, 56, 200),
        panel_radius=12,
        stroke_fill_rgb=(18, 8, 30),
        particle_rgb=(255, 210, 120),
        particle_count=28,
        auto_beat_interval_s=2.3,
        beat_angle_deg=0.7,
        default_transition="zoom_punch_cut",
        music_mood="warm_folk",
        art_prompt_direction="Indian folk-pop illustration, marigold and indigo palette, festive patterns",
    ),
    "kerala-mural-story": ChannelTheme(
        archetype="kerala-mural-story",
        caption_style="warm_storybook",
        accent_rgb=(255, 204, 82),
        panel_rgba=(16, 26, 22, 196),
        panel_border_rgba=(255, 204, 82, 190),
        panel_radius=12,
        stroke_fill_rgb=(10, 18, 14),
        particle_rgb=(255, 224, 150),
        particle_count=24,
        grain_boost=1.1,
        auto_beat_interval_s=3.5,
        beat_zoom_step=0.06,
        beat_angle_deg=0.3,
        handheld_amp=0.5,
        default_transition="light_leak",
        music_mood="calm_nilo",
        art_prompt_direction="Kerala mural painting style, ochre green and red earth pigments, ornate borders",
    ),
}

DEFAULT_THEME = CHANNEL_THEMES["cinematic-painterly"]


def get_channel_theme(ch_or_archetype: Any) -> ChannelTheme:
    """Resolve a theme from a ChannelConfig-like object, dict, or archetype string."""
    if ch_or_archetype is None:
        return DEFAULT_THEME
    if isinstance(ch_or_archetype, str):
        key = ch_or_archetype
    elif isinstance(ch_or_archetype, dict):
        key = ch_or_archetype.get("style_archetype", "")
    else:
        key = getattr(ch_or_archetype, "style_archetype", "") or ""
    return CHANNEL_THEMES.get(key, DEFAULT_THEME)
