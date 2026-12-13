from __future__ import annotations

import json
import os
import shutil
import sys
from pathlib import Path
from typing import Any

import boto3
import requests

R2_FREE_STORAGE_LIMIT_BYTES = 10_000_000_000
R2_DEFAULT_WARN_BYTES = 7_000_000_000
R2_DEFAULT_HARD_CAP_BYTES = 8_500_000_000
R2_MAX_ALLOWED_HARD_CAP_BYTES = 9_000_000_000
R2_DEFAULT_MAX_SINGLE_FILE_BYTES = 500_000_000


class R2FreeTierLimitError(RuntimeError):
    """Raised before uploading when an R2 upload would threaten the 10 GB monthly free limit."""


def get_r2_bucket_usage_bytes(s3_client: Any, bucket: str) -> tuple[int, int]:
    total_bytes = 0
    object_count = 0
    token: str | None = None
    while True:
        kwargs: dict[str, Any] = {"Bucket": bucket, "MaxKeys": 1000}
        if token:
            kwargs["ContinuationToken"] = token
        resp = s3_client.list_objects_v2(**kwargs)
        for item in resp.get("Contents") or []:
            total_bytes += int(item.get("Size", 0) or 0)
            object_count += 1
        if not resp.get("IsTruncated"):
            break
        token = resp.get("NextContinuationToken")
        if not token:
            break
    return total_bytes, object_count


def check_r2_free_tier_budget(
    s3_client: Any,
    bucket: str,
    incoming_bytes: int,
    *,
    warn_bytes: int = R2_DEFAULT_WARN_BYTES,
    hard_cap_bytes: int = R2_DEFAULT_HARD_CAP_BYTES,
    max_single_file_bytes: int = R2_DEFAULT_MAX_SINGLE_FILE_BYTES,
) -> dict[str, Any]:
    effective_hard_cap = min(max(1_000_000, int(hard_cap_bytes)), R2_MAX_ALLOWED_HARD_CAP_BYTES)
    effective_warn = min(max(1_000_000, int(warn_bytes)), effective_hard_cap)
    effective_max_file = max(1_000_000, int(max_single_file_bytes))

    if incoming_bytes > effective_max_file:
        raise R2FreeTierLimitError(
            f"R2 upload blocked for '{bucket}': file size ({incoming_bytes / 1e6:.2f} MB) "
            f"exceeds single-file safety limit ({effective_max_file / 1e6:.0f} MB)."
        )

    current_bytes, object_count = get_r2_bucket_usage_bytes(s3_client, bucket)
    projected_bytes = current_bytes + int(incoming_bytes)

    if projected_bytes > effective_hard_cap:
        raise R2FreeTierLimitError(
            f"R2 free-tier circuit breaker blocked upload to '{bucket}': "
            f"current={current_bytes / 1e9:.3f} GB + incoming={incoming_bytes / 1e6:.2f} MB = "
            f"{projected_bytes / 1e9:.3f} GB exceeds hard cap {effective_hard_cap / 1e9:.2f} GB "
            f"(Cloudflare R2 monthly free tier is 10.00 GB). Approve/run R2 cleanup first."
        )

    if projected_bytes >= effective_warn:
        print(
            f"[R2 Free-Tier Warning] bucket='{bucket}' projected={projected_bytes / 1e9:.3f} GB "
            f"/ 10.00 GB free allowance (hard cap {effective_hard_cap / 1e9:.2f} GB).",
            file=sys.stderr,
        )

    return {
        "current_bytes": current_bytes,
        "object_count": object_count,
        "incoming_bytes": int(incoming_bytes),
        "projected_bytes": projected_bytes,
        "warn_bytes": effective_warn,
        "hard_cap_bytes": effective_hard_cap,
        "free_limit_bytes": R2_FREE_STORAGE_LIMIT_BYTES,
    }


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
        if os.environ.get("R2_FREE_TIER_GUARD", "true").strip().lower() != "false":
            warn_b = int(os.environ.get("R2_WARN_STORAGE_LIMIT_BYTES", str(R2_DEFAULT_WARN_BYTES)))
            hard_b = int(os.environ.get("R2_HARD_STORAGE_LIMIT_BYTES", str(R2_DEFAULT_HARD_CAP_BYTES)))
            max_f = int(os.environ.get("R2_MAX_SINGLE_FILE_BYTES", str(R2_DEFAULT_MAX_SINGLE_FILE_BYTES)))
            check_r2_free_tier_budget(
                s3,
                bucket,
                local_path.stat().st_size,
                warn_bytes=warn_b,
                hard_cap_bytes=hard_b,
                max_single_file_bytes=max_f,
            )

        ext = local_path.suffix.lower()
        ctype = {
            ".mp4": "video/mp4",
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".srt": "text/plain; charset=utf-8",
        }.get(ext, "application/octet-stream")
        s3.upload_file(
            str(local_path),
            bucket,
            object_key,
            ExtraArgs={"ContentType": ctype, "StorageClass": "STANDARD"},
        )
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

    job_spec_data: dict[str, Any] = {}
    if (job_dir / "job.json").exists():
        try:
            job_spec_data = json.loads((job_dir / "job.json").read_text("utf-8"))
        except Exception:
            job_spec_data = {}

    caps_data: dict[str, Any] = {}
    cap_path = job_dir / "publishing" / "captions.json"
    if cap_path.exists():
        try:
            caps_data = json.loads(cap_path.read_text("utf-8"))
        except Exception:
            caps_data = {}

    resolved_caption = (caption or "").strip()
    if not resolved_caption and caps_data:
        resolved_caption = str(
            caps_data.get("facebook_caption")
            or caps_data.get("youtube_description")
            or caps_data.get("threads_caption")
            or ""
        ).strip()
        pinned_q = str(caps_data.get("pinned_first_comment") or "").strip()
        if pinned_q and "?" in pinned_q and pinned_q.lower() not in resolved_caption.lower():
            resolved_caption = f"{resolved_caption}\n\n{pinned_q}".strip()

    resolved_hashtags = hashtags
    if resolved_hashtags is None:
        extracted_tags: list[str] = []
        seen_tags: set[str] = set()
        for raw_tag in caps_data.get("hashtags") or []:
            t = str(raw_tag).strip()
            if t and not t.startswith("#"):
                t = f"#{t}"
            if len(t) > 1 and t.lower() not in seen_tags:
                seen_tags.add(t.lower())
                extracted_tags.append(t)
        for text_blob in (
            str(caps_data.get("youtube_description") or ""),
            str(caps_data.get("facebook_caption") or ""),
        ):
            for tok in text_blob.split():
                clean_tok = tok.strip(".,!?;:\"'()")
                if clean_tok.startswith("#") and len(clean_tok) > 1 and clean_tok.lower() not in seen_tags:
                    seen_tags.add(clean_tok.lower())
                    extracted_tags.append(clean_tok)
        if not extracted_tags:
            for kw in job_spec_data.get("keywords") or []:
                alnum = "".join(c for c in str(kw) if c.isalnum())
                if alnum:
                    tag = f"#{alnum}"
                    if tag.lower() not in seen_tags:
                        seen_tags.add(tag.lower())
                        extracted_tags.append(tag)
                if len(extracted_tags) >= 5:
                    break
        resolved_hashtags = extracted_tags[:5]

    resolved_sources = sources if sources is not None else [str(s) for s in (job_spec_data.get("sources") or []) if str(s).strip()]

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
        "caption": resolved_caption,
        "chapters": chapters_text,
        "hashtags": resolved_hashtags or [],
        "sources": resolved_sources,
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
