from __future__ import annotations

import json
import textwrap
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw

from .config_loader import get_channel
from .fonts import load_font

CARD_PALETTES = [
    ("#14213D", "#FCA311", "#FFFFFF"),
    ("#1B4332", "#95D5B2", "#FFFFFF"),
    ("#2B193D", "#FF9F1C", "#FFFFFF"),
    ("#3D1E1E", "#FFD166", "#FFFFFF"),
]


def _draw_square_option(
    out_path: Path,
    option_num: int,
    label: str,
    subtitle: str,
    language: str,
    preset: str,
    palette: tuple[str, str, str],
) -> Path:
    w, h = 1080, 1080
    bg_hex, acc_hex, fg_hex = palette
    img = Image.new("RGB", (w, h), bg_hex)
    d = ImageDraw.Draw(img)

    # Bold top bar & option badge
    d.rectangle((0, 0, w, 24), fill=acc_hex)
    d.rounded_rectangle((70, 72, 270, 162), radius=24, fill=acc_hex)
    f_badge = load_font(48, language="en", preset=preset, role="heading")
    d.text((170, 117), f"OP {option_num}", font=f_badge, fill="#111318", anchor="mm")

    # Wrapped main label using HarfBuzz/raqm font
    f_main = load_font(86, language=language, preset=preset, role="heading")
    lines = textwrap.wrap(label.strip(), width=16)[:3]
    while len(lines) > 2 and f_main.size > 54:
        f_main = load_font(f_main.size - 8, language=language, preset=preset, role="heading")
        lines = textwrap.wrap(label.strip(), width=18)[:3]

    lh = f_main.size * 1.24
    y0 = (h - lh * len(lines)) / 2 - 20
    for i, ln in enumerate(lines):
        d.text((w / 2, y0 + i * lh), ln, font=f_main, fill=fg_hex, anchor="ma")

    if subtitle:
        f_sub = load_font(40, language=language, preset=preset, role="caption")
        d.text((w / 2, h - 135), subtitle[:42], font=f_sub, fill=acc_hex, anchor="mm")

    d.rectangle((0, h - 24, w, h), fill=acc_hex)
    img.save(out_path, quality=92)
    return out_path


def generate_poll_pack(
    out_dir: Path,
    channel_slug: str,
    question: str,
    options: list[dict[str, str]],
    language: str | None = None,
    config_dir: Path | None = None,
) -> dict[str, Any]:
    """
    Generates:
    - 4 square 1080x1080 YouTube Community Image Poll cards
    - 1 1080x1350 visual comparison poll image for IG/FB/Bluesky
    - Native Meta Threads Poll API payload (text + poll_attachment)
    """
    if not (2 <= len(options) <= 4):
        raise ValueError("Polls require between 2 and 4 options")

    ch = get_channel(channel_slug, config_dir=config_dir)
    lang = language or ch.language
    preset = ch.typography
    out_dir.mkdir(parents=True, exist_ok=True)

    card_files: list[str] = []
    for idx, opt in enumerate(options, 1):
        fp = out_dir / f"poll-option-{idx}.png"
        _draw_square_option(
            fp,
            idx,
            opt["label"],
            opt.get("subtitle", ""),
            lang,
            preset,
            CARD_PALETTES[(idx - 1) % len(CARD_PALETTES)],
        )
        card_files.append(fp.name)

    # Combined 1080x1350 social poll visual card
    sw, sh = 1080, 1350
    social = Image.new("RGB", (sw, sh), "#121620")
    ds = ImageDraw.Draw(social)
    f_q = load_font(60, language=lang, preset=preset, role="heading")
    q_lines = textwrap.wrap(question.strip(), width=24)[:3]
    for i, ql in enumerate(q_lines):
        ds.text((sw / 2, 110 + i * 74), ql, font=f_q, fill="#FFFFFF", anchor="ma")

    grid_y = 370
    cell_w, cell_h = 470, 420
    for idx, fname in enumerate(card_files):
        tile = Image.open(out_dir / fname).resize((cell_w, cell_h))
        gx = 55 + (idx % 2) * (cell_w + 30)
        gy = grid_y + (idx // 2) * (cell_h + 30)
        social.paste(tile, (gx, gy))
    social_card = out_dir / "social-poll.png"
    social.save(social_card, quality=90)

    # Threads API supports max 4 options, 25 chars each
    threads_poll: dict[str, str] = {
        "option_a": options[0]["label"][:25],
        "option_b": options[1]["label"][:25],
    }
    if len(options) >= 3:
        threads_poll["option_c"] = options[2]["label"][:25]
    if len(options) >= 4:
        threads_poll["option_d"] = options[3]["label"][:25]

    yt_lines = [question, ""]
    for idx, opt in enumerate(options, 1):
        yt_lines.append(f"{idx}. {opt['label']}")
    yt_lines.append("")
    yt_lines.append(f"Vote below! — {ch.brand_name}")

    pack = {
        "channel_slug": channel_slug,
        "brand_name": ch.brand_name,
        "language": lang,
        "question": question,
        "options": options,
        "card_images": card_files,
        "social_visual_card": social_card.name,
        "youtube_community_copy": "\n".join(yt_lines),
        "threads_api_payload": {
            "media_type": "TEXT",
            "text": question[:500],
            "poll_attachment": threads_poll,
        },
    }
    (out_dir / "poll-pack.json").write_text(json.dumps(pack, ensure_ascii=False, indent=2), "utf-8")
    return pack
