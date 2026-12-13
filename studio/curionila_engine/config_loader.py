from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field


def resolve_project_root() -> Path:
    env_root = os.environ.get("CURIONILA_ROOT")
    if env_root:
        return Path(env_root).resolve()
    here = Path(__file__).resolve()
    for candidate in (here.parents[2], Path.cwd(), Path("/home/antigravity/curionila-studio")):
        if (candidate / "config" / "channels.json").exists():
            return candidate.resolve()
    return here.parents[2]


PROJECT_ROOT = resolve_project_root()
CONFIG_DIR = PROJECT_ROOT / "config"


class DestinationConfig(BaseModel):
    integration_id: str | None = None
    hub: str | None = None
    token_key: str | None = None
    handle: str | None = None
    page_id: str | None = None
    mode: str = "native_mp4"
    short_only: bool = False
    verified: bool = False


class CompanionShortBridge(BaseModel):
    enabled: bool = False
    delay_hours_after_longform: int = 14
    aspect_ratio: str = "1080x1920"
    target_duration_s: list[int] = Field(default_factory=lambda: [28, 45])


class ChannelConfig(BaseModel):
    slug: str
    status: str = "active"
    priority: str = "medium"
    brand_name: str
    youtube_handle: str
    youtube_channel_id: str = ""
    legacy_postiz_id: str = ""
    audience_region: str = ""
    language: str
    languages_supported: list[str] = Field(default_factory=list)
    font_script: str = "latin"
    default_format: str = "short"
    aspect_ratio: str = "1080x1920"
    target_duration_s: list[int] = Field(default_factory=lambda: [25, 60])
    longform_target_duration_s: list[int] = Field(default_factory=lambda: [240, 480])
    short_slots_utc: list[str] = Field(default_factory=list)
    language_slots_utc: dict[str, list[str]] = Field(default_factory=dict)
    longform_slots_utc: list[str] = Field(default_factory=list)
    longform_days_utc: list[str] = Field(default_factory=list)
    avoid_utc_hours: list[int] = Field(default_factory=list)
    language_avoid_utc_hours: dict[str, list[int]] = Field(default_factory=dict)
    min_gap_hours: int = 2
    max_per_day: int = 1
    phone_verified: bool = False
    use_hook_intro_cover: bool = True
    pin_first_comment: bool = True
    approval_mode: str = "ramp"
    human_verify_first_n: int = 3
    allow_photoreal_ai: bool = False
    default_playlist: str | None = None
    companion_short_bridge: CompanionShortBridge | None = None
    voices: dict[str, str] = Field(default_factory=dict)
    style_archetype: str = "cinematic-painterly"
    typography: str = "cinematic_serif_sans"
    color_lut: str = "payoff_gold"
    music_mood: str = "curiosity_pulse"
    hook_preset: str = "instant_action_punch"
    destinations: dict[str, DestinationConfig] = Field(default_factory=dict)


class ChannelsRegistry(BaseModel):
    schema_version: int
    updated_at: str
    owner_google_account: str
    shared_hubs: dict[str, Any]
    channels: dict[str, ChannelConfig]


def load_channels(config_dir: Path | None = None) -> ChannelsRegistry:
    d = config_dir or CONFIG_DIR
    data = json.loads((d / "channels.json").read_text("utf-8"))
    return ChannelsRegistry.model_validate(data)


def get_channel(slug: str, config_dir: Path | None = None) -> ChannelConfig:
    reg = load_channels(config_dir)
    if slug not in reg.channels:
        raise KeyError(f"Unknown channel slug: {slug}")
    return reg.channels[slug]


def load_policy(config_dir: Path | None = None) -> dict[str, Any]:
    d = config_dir or CONFIG_DIR
    return json.loads((d / "policy.json").read_text("utf-8"))


def load_experiments(config_dir: Path | None = None) -> dict[str, Any]:
    d = config_dir or CONFIG_DIR
    return json.loads((d / "experiments.json").read_text("utf-8"))


def load_playbook(config_dir: Path | None = None) -> dict[str, Any]:
    d = config_dir or CONFIG_DIR
    return json.loads((d / "playbook-sprint.json").read_text("utf-8"))
