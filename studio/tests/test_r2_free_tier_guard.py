from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from curionila_engine import publisher_client
from curionila_engine.publisher_client import (
    R2_MAX_ALLOWED_HARD_CAP_BYTES,
    R2FreeTierLimitError,
    check_r2_free_tier_budget,
    get_r2_bucket_usage_bytes,
    upload_media_file,
)


def _configure_dummy_r2_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("R2_ENDPOINT_URL", "https://dummy-r2.example.invalid")
    monkeypatch.setenv("R2_BUCKET_NAME", "curionila-media")
    monkeypatch.setenv("R2_PUBLIC_BASE_URL", "https://pub-dummy.r2.dev")
    monkeypatch.setenv("R2_ACCESS_KEY_ID", "dummy-access-key")
    monkeypatch.setenv("R2_SECRET_ACCESS_KEY", "dummy-secret-key")
    monkeypatch.delenv("R2_FREE_TIER_GUARD", raising=False)
    monkeypatch.delenv("R2_WARN_STORAGE_LIMIT_BYTES", raising=False)
    monkeypatch.delenv("R2_HARD_STORAGE_LIMIT_BYTES", raising=False)
    monkeypatch.delenv("R2_MAX_SINGLE_FILE_BYTES", raising=False)


def _mock_s3_with_pages(monkeypatch: pytest.MonkeyPatch, pages: list[dict]) -> MagicMock:
    s3 = MagicMock()
    s3.list_objects_v2.side_effect = pages
    monkeypatch.setattr(publisher_client.boto3, "client", MagicMock(return_value=s3))
    return s3


def test_upload_under_hard_cap_succeeds_with_standard_storage_class(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_dummy_r2_env(monkeypatch)
    media_file = tmp_path / "clip.mp4"
    media_file.write_bytes(b"\x00" * 1024)

    s3 = _mock_s3_with_pages(
        monkeypatch,
        [{"Contents": [{"Key": "existing/clip0.mp4", "Size": 1_000_000}], "IsTruncated": False}],
    )

    url = upload_media_file(media_file, "jobs/test/clip.mp4")

    assert url == "https://pub-dummy.r2.dev/jobs/test/clip.mp4"
    s3.upload_file.assert_called_once_with(
        str(media_file),
        "curionila-media",
        "jobs/test/clip.mp4",
        ExtraArgs={"ContentType": "video/mp4", "StorageClass": "STANDARD"},
    )


def test_upload_in_warning_zone_logs_warning_and_succeeds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _configure_dummy_r2_env(monkeypatch)
    media_file = tmp_path / "warn_clip.mp4"
    media_file.write_bytes(b"\x00" * 1024)

    s3 = _mock_s3_with_pages(
        monkeypatch,
        [{"Contents": [{"Key": "existing/big.mp4", "Size": 7_200_000_000}], "IsTruncated": False}],
    )

    url = upload_media_file(media_file, "jobs/test/warn_clip.mp4")

    assert url == "https://pub-dummy.r2.dev/jobs/test/warn_clip.mp4"
    s3.upload_file.assert_called_once()
    captured = capsys.readouterr()
    assert "[R2 Free-Tier Warning]" in captured.err


def test_upload_exceeding_hard_cap_raises_and_blocks_upload(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_dummy_r2_env(monkeypatch)
    media_file = tmp_path / "over_cap.mp4"
    media_file.write_bytes(b"\x00" * 16)

    orig_stat = Path.stat
    monkeypatch.setattr(
        Path,
        "stat",
        lambda self, *a, **kw: SimpleNamespace(st_size=20_000_000)
        if self == media_file
        else orig_stat(self, *a, **kw),
    )

    s3 = _mock_s3_with_pages(
        monkeypatch,
        [{"Contents": [{"Key": "existing/nearly_full.mp4", "Size": 8_490_000_000}], "IsTruncated": False}],
    )

    with pytest.raises(R2FreeTierLimitError, match="hard cap"):
        upload_media_file(media_file, "jobs/test/over_cap.mp4")

    s3.upload_file.assert_not_called()


def test_single_file_exceeding_max_bytes_is_blocked_before_listing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_dummy_r2_env(monkeypatch)
    huge_file = tmp_path / "huge.mp4"
    huge_file.write_bytes(b"\x00" * 16)

    orig_stat = Path.stat
    monkeypatch.setattr(
        Path,
        "stat",
        lambda self, *a, **kw: SimpleNamespace(st_size=500_000_001)
        if self == huge_file
        else orig_stat(self, *a, **kw),
    )

    s3 = _mock_s3_with_pages(monkeypatch, [])

    with pytest.raises(R2FreeTierLimitError, match="single-file safety limit"):
        upload_media_file(huge_file, "jobs/test/huge.mp4")

    s3.list_objects_v2.assert_not_called()
    s3.upload_file.assert_not_called()


def test_env_hard_cap_override_is_clamped_to_9gb(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _configure_dummy_r2_env(monkeypatch)
    monkeypatch.setenv("R2_HARD_STORAGE_LIMIT_BYTES", "25000000000")
    media_file = tmp_path / "clamped.mp4"
    media_file.write_bytes(b"\x00" * 16)

    orig_stat = Path.stat
    monkeypatch.setattr(
        Path,
        "stat",
        lambda self, *a, **kw: SimpleNamespace(st_size=100_000_000)
        if self == media_file
        else orig_stat(self, *a, **kw),
    )

    s3 = _mock_s3_with_pages(
        monkeypatch,
        [{"Contents": [{"Key": "existing/a.mp4", "Size": 8_950_000_000}], "IsTruncated": False}],
    )

    # First confirm direct budget helper clamps hard cap to 9_000_000_000
    s3_direct = MagicMock()
    s3_direct.list_objects_v2.return_value = {"Contents": [], "IsTruncated": False}
    budget = check_r2_free_tier_budget(
        s3_direct, "curionila-media", 1_000, hard_cap_bytes=25_000_000_000
    )
    assert budget["hard_cap_bytes"] == R2_MAX_ALLOWED_HARD_CAP_BYTES == 9_000_000_000

    # 8.95 GB + 0.10 GB = 9.05 GB > 9.00 GB ceiling -> blocked!
    with pytest.raises(R2FreeTierLimitError, match="hard cap"):
        upload_media_file(media_file, "jobs/test/clamped.mp4")

    s3.upload_file.assert_not_called()


def test_paginated_list_objects_v2_sums_usage_accurately() -> None:
    s3 = MagicMock()
    s3.list_objects_v2.side_effect = [
        {
            "Contents": [
                {"Key": "a.mp4", "Size": 1_250_000},
                {"Key": "b.mp4", "Size": 2_750_000},
            ],
            "IsTruncated": True,
            "NextContinuationToken": "tok-page-2",
        },
        {
            "Contents": [
                {"Key": "c.mp4", "Size": 6_000_000},
            ],
            "IsTruncated": False,
        },
    ]

    total_bytes, count = get_r2_bucket_usage_bytes(s3, "curionila-media")

    assert total_bytes == 10_000_000
    assert count == 3
    assert s3.list_objects_v2.call_count == 2
    assert s3.list_objects_v2.call_args_list[1].kwargs["ContinuationToken"] == "tok-page-2"
