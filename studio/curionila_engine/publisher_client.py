from __future__ import annotations

import json
import os
import shutil
from pathlib import Path
from typing import Any

import boto3
import requests


def upload_media_file(local_path: Path, object_key: str) -> str:
    """
    Uploads media to Cloudflare R2 if configured, otherwise copies into
    SERVER_MEDIA_DIR (or returns relative local file URL) for zero-friction self-hosting.
    """
    endpoint = os.environ.get("R2_ENDPOINT_URL", "").strip()
    bucket = os.environ.get("R2_BUCKET_NAME", "").strip()
    public_base = os.environ.get("R2_PUBLIC_BASE_URL", "").strip().rstrip("/")
    access_key = os.environ.get("R2_ACCESS_KEY_ID", "").strip()
    secret_key = os.environ.get("R2_SECRET_ACCESS_KEY", "").strip()

    if endpoint and bucket and access_key and secret_key:
        s3 = boto3.client(
            "s3",
            endpoint_url=endpoint,
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
            region_name="auto",
        )
        ext = local_path.suffix.lower()
        ctype = {
            ".mp4": "video/mp4",
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".srt": "text/plain; charset=utf-8",
        }.get(ext, "application/octet-stream")
        s3.upload_file(str(local_path), bucket, object_key, ExtraArgs={"ContentType": ctype})
        if public_base:
            return f"{public_base}/{object_key}"
        return f"{endpoint.rstrip('/')}/{bucket}/{object_key}"

    # Local media fallback served by Node server /media/*
    media_dir = Path(os.environ.get("SERVER_MEDIA_DIR", Path.cwd() / "server" / "data" / "media"))
    dest = media_dir / object_key
    dest.parent.mkdir(parents=True, exist_ok=True)
    if local_path.resolve() != dest.resolve():
        shutil.copy2(local_path, dest)
    return f"/media/{object_key}"


def submit_job_to_server(
    job_dir: Path,
    server_url: str,
    api_secret: str = "",
    caption: str = "",
    hashtags: list[str] | None = None,
    sources: list[str] | None = None,
    disclosure: str = "Original educational animation. Synthetic narration. Illustrations, not to scale.",
    contains_realistic_ai: bool = False,
    parent_longform_job_id: str | None = None,
    is_breaking_trend: bool = False,
) -> dict[str, Any]:
    render_rep = json.loads((job_dir / "render-report.json").read_text("utf-8"))
    qa_rep = json.loads((job_dir / "qa-technical.json").read_text("utf-8"))
    cid = render_rep["job_id"]

    video_file = job_dir / render_rep["file"]
    video_url = upload_media_file(video_file, f"jobs/{cid}/{video_file.name}")

    cover_url = None
    thumb_b_url = None
    pub_dir = job_dir / "publishing"
    if pub_dir.exists():
        for cand in [f"cover-{render_rep['language']}.png", "thumb-A.png"]:
            if (pub_dir / cand).exists():
                cover_url = upload_media_file(pub_dir / cand, f"jobs/{cid}/{cand}")
                break
        if (pub_dir / "thumb-B.png").exists():
            thumb_b_url = upload_media_file(pub_dir / "thumb-B.png", f"jobs/{cid}/thumb-B.png")

    sheets_urls: dict[str, str] = {}
    for k, fname in (qa_rep.get("sheets") or {}).items():
        if fname and (job_dir / fname).exists():
            sheets_urls[k] = upload_media_file(job_dir / fname, f"jobs/{cid}/{fname}")

    chapters_text = None
    if render_rep.get("chapters_file") and (job_dir / render_rep["chapters_file"]).exists():
        chapters_text = (job_dir / render_rep["chapters_file"]).read_text("utf-8")

    payload = {
        "content_id": cid,
        "channel_slug": render_rep["channel_slug"],
        "format": render_rep["format"],
        "language": render_rep["language"],
        "title": render_rep["title"],
        "caption": caption,
        "chapters": chapters_text,
        "hashtags": hashtags or [],
        "sources": sources or [],
        "disclosure": disclosure,
        "contains_realistic_ai": contains_realistic_ai,
        "style_family": render_rep.get("style", ""),
        "hook_preset": render_rep.get("hook_preset", ""),
        "video_url": video_url,
        "cover_url": cover_url,
        "thumb_b_url": thumb_b_url,
        "qa_sheets": sheets_urls,
        "video_sha256": qa_rep["video_sha256"],
        "script_sha256": qa_rep["script_sha256"],
        "qa_passed": bool(qa_rep["passed"]),
        "duration_seconds": qa_rep["duration_seconds"],
        "parent_longform_job_id": parent_longform_job_id,
        "is_breaking_trend": is_breaking_trend,
    }

    headers = {"Content-Type": "application/json"}
    if api_secret:
        headers["x-studio-secret"] = api_secret

    resp = requests.post(f"{server_url.rstrip('/')}/api/jobs", json=payload, headers=headers, timeout=30)
    resp.raise_for_status()
    return resp.json()


def submit_poll_pack_to_server(
    poll_dir: Path,
    server_url: str,
    api_secret: str = "",
) -> dict[str, Any]:
    pack = json.loads((poll_dir / "poll-pack.json").read_text("utf-8"))
    slug = pack["channel_slug"]
    tag = poll_dir.name
    uploaded_cards = [
        upload_media_file(poll_dir / fname, f"polls/{slug}/{tag}/{fname}")
        for fname in pack["card_images"]
        if (poll_dir / fname).exists()
    ]
    social_url = None
    if (poll_dir / pack["social_visual_card"]).exists():
        social_url = upload_media_file(poll_dir / pack["social_visual_card"], f"polls/{slug}/{tag}/{pack['social_visual_card']}")

    payload = {
        "channel_slug": slug,
        "language": pack["language"],
        "question": pack["question"],
        "options": pack["options"],
        "card_image_urls": uploaded_cards,
        "social_visual_url": social_url,
        "youtube_community_copy": pack["youtube_community_copy"],
        "threads_api_payload": pack["threads_api_payload"],
    }
    headers = {"Content-Type": "application/json"}
    if api_secret:
        headers["x-studio-secret"] = api_secret
    resp = requests.post(f"{server_url.rstrip('/')}/api/polls", json=payload, headers=headers, timeout=30)
    resp.raise_for_status()
    return resp.json()
