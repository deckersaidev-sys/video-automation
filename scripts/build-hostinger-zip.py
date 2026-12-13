#!/usr/bin/env python3
"""Build a standalone, Hostinger hPanel upload-ready Node.js webapp zip archive."""

import os
import sys
import zipfile
from pathlib import Path

MINIMAL_ENV_EXAMPLE = """DRY_RUN=true
PUBLIC_BASE_URL=https://vantalume.com
STUDIO_API_SECRET=
TOKEN_ENCRYPTION_KEY=
"""


def build_hostinger_zip(output_path: Path) -> Path:
    repo_root = Path(__file__).resolve().parent.parent
    server_dir = repo_root / "server"
    config_dir = repo_root / "config"

    output_path.parent.mkdir(parents=True, exist_ok=True)
    if output_path.exists():
        output_path.unlink()

    root_files = ["package.json", "package-lock.json", "tsconfig.json"]
    with zipfile.ZipFile(output_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        zf.writestr(".env.example", MINIMAL_ENV_EXAMPLE.encode("utf-8"))

        for fname in root_files:
            src = server_dir / fname
            if not src.exists():
                raise FileNotFoundError(f"Missing required server file: {src}")
            zinfo = zipfile.ZipInfo.from_file(src, fname)
            zf.writestr(zinfo, src.read_bytes())

        for subdir in ("src", "public"):
            base = server_dir / subdir
            for root, _dirs, files in os.walk(base):
                root_p = Path(root)
                for name in sorted(files):
                    src = root_p / name
                    arcname = src.relative_to(server_dir).as_posix()
                    zinfo = zipfile.ZipInfo.from_file(src, arcname)
                    zf.writestr(zinfo, src.read_bytes())

        for cfg_file in sorted(config_dir.glob("*.json")):
            arcname = f"config/{cfg_file.name}"
            zinfo = zipfile.ZipInfo.from_file(cfg_file, arcname)
            zf.writestr(zinfo, cfg_file.read_bytes())

    return output_path


def main() -> int:
    repo_root = Path(__file__).resolve().parent.parent
    default_out = repo_root / "outputs" / "curionila-hostinger-webapp.zip"
    out_path = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else default_out
    built = build_hostinger_zip(out_path)
    print(f"Built Hostinger webapp archive: {built} ({built.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
