from __future__ import annotations

from pathlib import Path
from PIL import ImageFont, features

FONT_CANDIDATES: dict[str, list[str]] = {
    "cinematic_serif_sans_caption": [
        "/usr/share/fonts/truetype/noto/NotoSans-Black.ttf",
        "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "C:/Windows/Fonts/seguibl.ttf",
    ],
    "cinematic_serif_sans_heading": [
        "/usr/share/fonts/truetype/noto/NotoSerif-Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf",
        "C:/Windows/Fonts/georgia.ttf",
    ],
    "playful_rounded_caption": [
        "/usr/share/fonts/truetype/noto/NotoSans-ExtraBold.ttf",
        "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "C:/Windows/Fonts/ariblk.ttf",
    ],
    "bold_grotesk_caption": [
        "/usr/share/fonts/truetype/noto/NotoSans-Black.ttf",
        "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    ],
    "noir_condensed_caption": [
        "/usr/share/fonts/truetype/noto/NotoSans-CondensedBlack.ttf",
        "/usr/share/fonts/truetype/noto/NotoSans-CondensedBold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSansCondensed-Bold.ttf",
    ],
    "tech_geometric_caption": [
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
        "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ],
    "editorial_serif_caption": [
        "/usr/share/fonts/truetype/noto/NotoSerif-Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf",
    ],
    "comic_impact_caption": [
        "/usr/share/fonts/truetype/noto/NotoSans-Black.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "C:/Windows/Fonts/ariblk.ttf",
    ],
    "voxel_block_caption": [
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
        "/usr/share/fonts/truetype/noto/NotoSansMono-Bold.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationMono-Bold.ttf",
    ],
    "editorial_clean_caption": [
        "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    ],
    "devanagari_bold_caption": [
        "/usr/share/fonts/truetype/noto/NotoSansDevanagari-Bold.ttf",
        "/usr/share/fonts/truetype/noto/NotoSansDevanagariUI-Bold.ttf",
        "/usr/share/fonts/truetype/lohit-devanagari/Lohit-Devanagari.ttf",
        "C:/Windows/Fonts/NirmalaB.ttf",
    ],
    "malayalam_bold_caption": [
        "/usr/share/fonts/truetype/noto/NotoSansMalayalam-Bold.ttf",
        "/usr/share/fonts/truetype/noto/NotoSansMalayalamUI-Bold.ttf",
        "/usr/share/fonts/opentype/malayalam/Manjari-Bold.otf",
        "/usr/share/fonts/opentype/malayalam/Gayathri-Bold.otf",
        "C:/Windows/Fonts/NirmalaB.ttf",
    ],
}

SCRIPT_DEFAULTS = {
    "hi": "devanagari_bold_caption",
    "devanagari": "devanagari_bold_caption",
    "ml": "malayalam_bold_caption",
    "malayalam": "malayalam_bold_caption",
}


def assert_raqm_support() -> bool:
    return bool(features.check("raqm"))


def resolve_font_path(
    language: str = "es",
    preset: str = "cinematic_serif_sans",
    role: str = "caption",
    script: str | None = None,
) -> str:
    lang_short = language.split("-")[0].lower()
    if script and script.lower() in SCRIPT_DEFAULTS:
        key = SCRIPT_DEFAULTS[script.lower()]
    elif lang_short in SCRIPT_DEFAULTS:
        key = SCRIPT_DEFAULTS[lang_short]
    else:
        candidate_key = f"{preset}_{role}"
        key = candidate_key if candidate_key in FONT_CANDIDATES else f"{preset}_caption"
        if key not in FONT_CANDIDATES:
            key = "cinematic_serif_sans_caption"

    for path in FONT_CANDIDATES.get(key, []):
        if Path(path).exists():
            return path

    # Fallback scan
    for fallback_list in FONT_CANDIDATES.values():
        for path in fallback_list:
            if Path(path).exists():
                return path
    raise FileNotFoundError(f"No suitable font found for language={language}, preset={preset}")


def load_font(
    size: int,
    language: str = "es",
    preset: str = "cinematic_serif_sans",
    role: str = "caption",
    script: str | None = None,
) -> ImageFont.FreeTypeFont:
    path = resolve_font_path(language=language, preset=preset, role=role, script=script)
    lang_short = language.split("-")[0].lower()
    if (lang_short in ("hi", "ml") or (script in ("devanagari", "malayalam"))) and features.check("raqm"):
        layout = ImageFont.Layout.RAQM
        return ImageFont.truetype(path, size, layout_engine=layout)
    if features.check("raqm"):
        return ImageFont.truetype(path, size, layout_engine=ImageFont.Layout.RAQM)
    return ImageFont.truetype(path, size)
