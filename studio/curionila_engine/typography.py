from __future__ import annotations

import html
import re
from dataclasses import dataclass

import numpy as np
from PIL import Image, ImageDraw

from .fonts import load_font


CAPTION_STOPWORDS: frozenset[str] = frozenset(
    {
        # English function / filler words (never accent-highlighted)
        "the", "a", "an", "and", "or", "but", "for", "nor", "so", "yet",
        "of", "in", "on", "at", "to", "by", "with", "from", "into", "onto",
        "is", "are", "was", "were", "be", "been", "being", "am",
        "it", "its", "you", "your", "yours", "this", "that", "these", "those",
        "more", "most", "when", "then", "than", "out", "right", "own",
        "make", "makes", "made", "all", "can", "cant", "do", "did", "does",
        "just", "very", "here", "there", "now", "who", "what", "why", "how",
        "not", "no", "yes", "up", "down", "over", "under", "about", "even",
        "still", "only", "also", "too", "as", "if", "we", "us", "our",
        "they", "them", "their", "my", "his", "her", "he", "she",
        "will", "would", "should", "could", "have", "has", "had",
        "some", "any", "each", "every", "much", "many",
        # Spanish function / filler words
        "el", "la", "los", "las", "un", "una", "unos", "unas",
        "y", "e", "o", "u", "pero", "sino", "para", "por", "de", "del",
        "en", "con", "sin", "sobre", "entre", "que", "quien", "como",
        "cuando", "donde", "cual", "es", "son", "era", "fue", "ser",
        "tu", "tus", "su", "sus", "mi", "mis", "nos", "te", "se", "lo",
        "le", "les", "me", "si", "ya", "mas", "muy", "hay",
        "esto", "esta", "ese", "esa", "aqui", "ahora",
        # Portuguese function / filler words
        "os", "as", "um", "uma", "ou", "mas", "do", "da", "dos", "das",
        "em", "ao", "aos", "com", "sem", "quem", "qual", "seu", "sua",
        "seus", "suas", "meu", "minha", "lhe", "sim", "nao", "mais",
        "muito", "isso", "isto",
        # Common Hindi & Malayalam particles / postpositions
        "के", "का", "की", "को", "में", "से", "पर", "और", "है", "हैं", "था", "थी", "थे",
        "यह", "वह", "एक", "भी", "तो", "ही", "कि", "नहीं",
        "ആണ്", "ഒരു", "ഇത്", "അത്", "ഈ", "ആ", "അല്ല",
    }
)


@dataclass
class WordTiming:
    text: str
    start_s: float
    end_s: float
    is_keyword: bool = False


@dataclass
class CaptionPhrase:
    start_s: float
    end_s: float
    words: list[WordTiming]
    full_phrase: str


def build_srt_cues(boundaries: list[dict], scene_text: str, offset_s: float) -> list[tuple[float, float, str]]:
    """Builds exact script-matched SRT cues without dropping any punctuation."""
    if not boundaries:
        return [(offset_s, offset_s + 2.0, scene_text)]

    starts: list[int] = []
    cur = 0
    for b in boundaries:
        tok = html.unescape(b["text"])
        st = scene_text.find(tok, cur)
        if st == -1:
            st = cur
        else:
            cur = st + len(tok)
        if st > 0 and scene_text[st - 1] in "¡¿“\"'":
            st -= 1
        starts.append(st)

    frags = [
        scene_text[0 if n == 0 else s : starts[n + 1] if n + 1 < len(starts) else len(scene_text)].strip()
        for n, s in enumerate(starts)
    ]

    groups: list[list[tuple[dict, str]]] = []
    cur_group: list[tuple[dict, str]] = []
    for b, frag in zip(boundaries, frags):
        cur_group.append((b, frag))
        txt_len = len(" ".join(x[1] for x in cur_group))
        if len(cur_group) >= 6 or txt_len >= 34 or re.search(r"[.?!।]$", frag):
            groups.append(cur_group)
            cur_group = []
    if cur_group:
        groups.append(cur_group)

    cues: list[tuple[float, float, str]] = []
    for idx, grp in enumerate(groups):
        st_t = offset_s + grp[0][0]["offset"] / 1e7
        if idx + 1 < len(groups):
            en_t = offset_s + groups[idx + 1][0][0]["offset"] / 1e7
        else:
            last = grp[-1][0]
            en_t = offset_s + (last["offset"] + last["duration"]) / 1e7 + 0.15
        en_t = max(st_t + 0.25, en_t)
        cues.append((st_t, en_t, " ".join(x[1] for x in grp)))
    return cues


def format_srt_timestamp(sec: float) -> str:
    ms = max(0, int(round(sec * 1000)))
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def build_caption_phrases(
    boundaries: list[dict],
    scene_text: str,
    offset_s: float,
    keywords: set[str] | None = None,
    max_words: int = 4,
    max_chars: int = 22,
) -> list[CaptionPhrase]:
    """Builds 2-4 word active-word kinetic caption phrases preserving punctuation."""
    kw = {k.lower() for k in (keywords or set())} - CAPTION_STOPWORDS
    if not boundaries:
        return []

    starts: list[int] = []
    cur = 0
    for b in boundaries:
        tok = html.unescape(b["text"])
        st = scene_text.find(tok, cur)
        if st == -1:
            st = cur
        else:
            cur = st + len(tok)
        if st > 0 and scene_text[st - 1] in "¡¿“\"'":
            st -= 1
        starts.append(st)

    frags = [
        scene_text[0 if n == 0 else s : starts[n + 1] if n + 1 < len(starts) else len(scene_text)].strip()
        for n, s in enumerate(starts)
    ]

    word_items: list[WordTiming] = []
    for n, (b, frag) in enumerate(zip(boundaries, frags)):
        w_st = offset_s + b["offset"] / 1e7
        w_en = w_st + max(0.12, b["duration"] / 1e7)
        if n + 1 < len(boundaries):
            nxt_st = offset_s + boundaries[n + 1]["offset"] / 1e7
            w_en = min(max(w_en, nxt_st), nxt_st)
        clean_low = re.sub(r"[^\w]", "", frag.lower(), flags=re.UNICODE)
        word_items.append(
            WordTiming(
                text=frag,
                start_s=w_st,
                end_s=w_en,
                is_keyword=(clean_low in kw) and (clean_low not in CAPTION_STOPWORDS),
            )
        )

    phrases: list[CaptionPhrase] = []
    buf: list[WordTiming] = []
    for wt in word_items:
        buf.append(wt)
        joined = " ".join(x.text for x in buf)
        if len(buf) >= max_words or len(joined) >= max_chars or re.search(r"[.,?!।]$", wt.text):
            phrases.append(
                CaptionPhrase(
                    start_s=buf[0].start_s,
                    end_s=buf[-1].end_s + 0.15,
                    words=list(buf),
                    full_phrase=joined,
                )
            )
            buf = []
    if buf:
        phrases.append(
            CaptionPhrase(
                start_s=buf[0].start_s,
                end_s=buf[-1].end_s + 0.15,
                words=list(buf),
                full_phrase=" ".join(x.text for x in buf),
            )
        )

    # Ensure monotonic non-overlapping phrase windows
    for i in range(len(phrases) - 1):
        phrases[i].end_s = min(phrases[i].end_s, phrases[i + 1].start_s)
    return phrases


class CaptionRenderer:
    """HarfBuzz-shaped kinetic active-word caption renderer with safe-zone bounds."""

    def __init__(
        self,
        width: int,
        height: int,
        language: str = "es",
        preset: str = "cinematic_serif_sans",
        script: str | None = None,
        accent_rgb: tuple[int, int, int] = (255, 206, 84),
        center_y_pct: float | None = None,
        theme=None,
    ):
        self.w = width
        self.h = height
        self.language = language
        self.preset = preset
        self.script = script
        self.theme = theme
        self.caption_style = getattr(theme, "caption_style", "glass_pill") if theme is not None else "glass_pill"
        self.accent_rgb = tuple(theme.accent_rgb) if theme is not None else accent_rgb
        self.is_vertical = height > width
        self.base_size = 64 if self.is_vertical else 56
        self.safe_max_w = int(width * (0.78 if self.is_vertical else 0.72))
        y_pct = center_y_pct if center_y_pct is not None else (0.722 if self.is_vertical else 0.85)
        self.center_y = int(height * y_pct)
        self._font_cache: dict[tuple[int, str], object] = {}
        self._phrase_cache: dict[tuple, Image.Image] = {}

    def _font(self, size: int, role: str = "caption"):
        if (size, role) not in self._font_cache:
            self._font_cache[(size, role)] = load_font(
                size, language=self.language, preset=self.preset, role=role, script=self.script
            )
        return self._font_cache[(size, role)]

    def render_active_phrase(self, phrase: CaptionPhrase, t_s: float) -> Image.Image:
        active_idx = -1
        for i, wt in enumerate(phrase.words):
            if wt.start_s <= t_s <= wt.end_s:
                active_idx = i
                break
        if active_idx == -1 and phrase.words and t_s >= phrase.words[-1].start_s:
            active_idx = len(phrase.words) - 1

        # Cache per (phrase text, active word index, keyword mask, vertical, style)
        kw_mask = tuple(w.is_keyword for w in phrase.words)
        cache_key = (phrase.full_phrase, active_idx, kw_mask, self.is_vertical, self.caption_style)
        if cache_key in self._phrase_cache:
            return self._phrase_cache[cache_key]

        is_indic = self.language.split("-")[0].lower() in ("hi", "ml") or self.script in ("devanagari", "malayalam")
        text_display = phrase.full_phrase if is_indic else phrase.full_phrase.upper()
        words_display = [w.text if is_indic else w.text.upper() for w in phrase.words]

        size = self.base_size
        font = self._font(size)
        dummy = ImageDraw.Draw(Image.new("RGBA", (10, 10)))
        while dummy.textlength(text_display, font=font) > self.safe_max_w and size > 34:
            size -= 4
            font = self._font(size)

        style = self.caption_style
        space_w = dummy.textlength(" ", font=font)
        word_widths = [dummy.textlength(wd, font=font) for wd in words_display]
        total_w = sum(word_widths) + space_w * max(0, len(words_display) - 1)
        pad_x, pad_y = (28, 16) if self.is_vertical else (32, 20)
        stripe_w = 0
        if style == "noir_bar":
            stripe_w = 8
            pad_x += 6
        elif style == "warm_storybook":
            pad_x += 20
        box_w = int(total_w + pad_x * 2 + stripe_w)
        box_h = int(size * 1.40 + pad_y * 2)
        shadow_dy = 5 if style == "comic_outline" else 0

        panel = Image.new("RGBA", (box_w, box_h + shadow_dy), (0, 0, 0, 0))
        d = ImageDraw.Draw(panel)
        self._draw_panel(d, box_w, box_h)

        stroke_rgb = tuple(self.theme.stroke_fill_rgb) if self.theme is not None else (8, 10, 16)
        cur_x = float(pad_x + stripe_w)
        text_y = float(pad_y + size * 0.12)
        for i, wd in enumerate(words_display):
            wt = phrase.words[i]
            is_active = i == active_idx
            if wt.is_keyword:
                fill = self.accent_rgb
                stroke_w = 6 if is_active else 5
            elif is_active:
                fill = (255, 255, 255)
                stroke_w = 5
            else:
                fill = (224, 230, 240)
                stroke_w = 4
            if style == "comic_outline":
                stroke_w = 8 if (is_active or wt.is_keyword) else 7
                d.text((cur_x, text_y + shadow_dy), wd, font=font, fill=stroke_rgb + (170,),
                       stroke_width=stroke_w, stroke_fill=stroke_rgb + (170,))
            elif style == "editorial_minimal":
                stroke_w = max(2, stroke_w - 2)
            d.text(
                (cur_x, text_y),
                wd,
                font=font,
                fill=fill + (255,),
                stroke_width=stroke_w,
                stroke_fill=stroke_rgb + (245,),
            )
            cur_x += word_widths[i] + space_w

        self._phrase_cache[cache_key] = panel
        return panel

    def _draw_panel(self, d: ImageDraw.ImageDraw, box_w: int, box_h: int) -> None:
        """Draw the caption backing panel for the active channel caption style."""
        style = self.caption_style
        th = self.theme
        if th is None or style == "glass_pill":
            fill = tuple(th.panel_rgba) if th is not None else (10, 14, 22, 205)
            radius = th.panel_radius if th is not None else 20
            d.rounded_rectangle((0, 0, box_w - 1, box_h - 1), radius=radius, fill=fill)
            return
        fill = tuple(th.panel_rgba)
        border = tuple(th.panel_border_rgba)
        accent = tuple(self.accent_rgb)
        if style == "comic_outline":
            return  # no panel: heavy outline + drop shadow carry legibility
        if style == "noir_bar":
            d.rectangle((0, 0, box_w - 1, box_h - 1), fill=fill)
            d.rectangle((0, 0, 7, box_h - 1), fill=accent + (255,))
            return
        if style == "tech_frame":
            r = th.panel_radius
            d.rounded_rectangle((0, 0, box_w - 1, box_h - 1), radius=r, fill=fill, outline=border, width=1)
            L, wdt = 22, 4
            for (x0, y0, sx, sy) in ((0, 0, 1, 1), (box_w - 1, 0, -1, 1), (0, box_h - 1, 1, -1), (box_w - 1, box_h - 1, -1, -1)):
                d.line([(x0, y0 + sy * L), (x0, y0), (x0 + sx * L, y0)], fill=accent + (255,), width=wdt)
            return
        if style == "warm_storybook":
            notch = max(10, box_h // 5)
            poly = [(0, 0), (box_w - 1, 0), (box_w - 1 - notch, box_h // 2), (box_w - 1, box_h - 1),
                    (0, box_h - 1), (notch, box_h // 2)]
            d.polygon(poly, fill=fill)
            d.line(poly + [poly[0]], fill=border if border[3] else accent + (200,), width=2)
            return
        if style == "editorial_minimal":
            d.rounded_rectangle((0, 0, box_w - 1, box_h - 1), radius=th.panel_radius, fill=fill)
            d.rectangle((0, box_h - 4, box_w - 1, box_h - 1), fill=accent + (230,))
            return
        d.rounded_rectangle((0, 0, box_w - 1, box_h - 1), radius=20, fill=fill)

    def _composite_slice(self, frame_rgb: np.ndarray, overlay: Image.Image, x: int, y: int) -> np.ndarray:
        oh, ow = overlay.height, overlay.width
        fh, fw = frame_rgb.shape[:2]
        x0, y0 = max(0, x), max(0, y)
        x1, y1 = min(fw, x + ow), min(fh, y + oh)
        if x1 <= x0 or y1 <= y0:
            return frame_rgb
        arr = np.asarray(overlay, dtype=np.float32)[y0 - y : y1 - y, x0 - x : x1 - x]
        alpha = arr[..., 3:4] / 255.0
        fg = arr[..., :3]
        bg = frame_rgb[y0:y1, x0:x1].astype(np.float32)
        frame_rgb[y0:y1, x0:x1] = np.clip(bg * (1.0 - alpha) + fg * alpha, 0, 255).astype(np.uint8)
        return frame_rgb

    def overlay_phrase(self, frame_rgb: np.ndarray, phrase: CaptionPhrase, t_s: float) -> np.ndarray:
        panel = self.render_active_phrase(phrase, t_s)
        dt = max(0.0, t_s - phrase.start_s)
        if dt < 0.10:
            scale = 0.94 + 0.06 * (dt / 0.10)
            panel = panel.resize((max(1, int(panel.width * scale)), max(1, int(panel.height * scale))), Image.BILINEAR)
        x = (self.w - panel.width) // 2
        y = self.center_y - panel.height // 2
        if self.is_vertical:
            y = max(210, min(1455 - panel.height, y))
        else:
            y = max(80, min(self.h - 60 - panel.height, y))
        return self._composite_slice(frame_rgb, panel, x, y)

    def overlay_badge(self, frame_rgb: np.ndarray, text: str, pos: tuple[int, int] = (46, 175)) -> np.ndarray:
        cache_key = (text, -99, self.is_vertical)
        pill = self._phrase_cache.get(cache_key)
        if pill is None:
            font = self._font(24, role="caption")
            dummy = ImageDraw.Draw(Image.new("RGBA", (10, 10)))
            tw = int(dummy.textlength(text, font=font))
            pill = Image.new("RGBA", (tw + 28, 42), (0, 0, 0, 0))
            dp = ImageDraw.Draw(pill)
            dp.rounded_rectangle((0, 0, pill.width - 1, pill.height - 1), radius=10, fill=(10, 14, 22, 145))
            dp.text((14, 8), text, font=font, fill=(235, 240, 248, 220))
            self._phrase_cache[cache_key] = pill
        return self._composite_slice(frame_rgb, pill, pos[0], pos[1])

    def draw_hook_banner_text(self, frame_rgb: np.ndarray, hook_text: str, t_s: float) -> np.ndarray:
        if t_s > 2.35 or not hook_text.strip():
            return frame_rgb
        fade = 1.0 if t_s < 1.85 else max(0.0, 1.0 - (t_s - 1.85) / 0.5)
        alpha = int(255 * fade)
        if alpha <= 4:
            return frame_rgb
        is_indic = self.language.split("-")[0].lower() in ("hi", "ml") or self.script in ("devanagari", "malayalam")
        txt = hook_text.strip() if is_indic else hook_text.strip().upper()

        size = 56 if self.is_vertical else 48
        max_w = int(self.w * 0.68)
        font = self._font(size, role="heading")
        dummy = ImageDraw.Draw(Image.new("RGBA", (10, 10)))
        while dummy.textlength(txt, font=font) > max_w and size > 30:
            size -= 3
            font = self._font(size, role="heading")

        tw = int(dummy.textlength(txt, font=font))
        card = Image.new("RGBA", (tw + 40, size + 40), (0, 0, 0, 0))
        ImageDraw.Draw(card).text(
            (20, 14),
            txt,
            font=font,
            fill=(255, 255, 255, alpha),
            stroke_width=4,
            stroke_fill=(8, 12, 20, alpha),
        )
        y_pos = (326 if self.is_vertical else 148) - size // 2
        return self._composite_slice(frame_rgb, card, (self.w - card.width) // 2, y_pos)
