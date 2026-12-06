"""Generate PyInstaller Windows VSVersionInfo metadata from APP_VERSION."""
from __future__ import annotations

import argparse
from pathlib import Path
import re

REPO_ROOT = Path(__file__).resolve().parents[1]
SERVER_PATH = REPO_ROOT / "src" / "server" / "server.py"
_APP_VERSION_RE = re.compile(r'APP_VERSION\s*=\s*["\']([^"\']+)["\']')


def read_app_version(server_path: Path = SERVER_PATH) -> str:
    """Read APP_VERSION from src/server/server.py without importing the full app."""
    text = server_path.read_text(encoding="utf-8")
    match = _APP_VERSION_RE.search(text)
    if not match:
        raise ValueError(f"Could not find APP_VERSION in {server_path}")
    return match.group(1).strip()


def normalize_version_tuple(version: str) -> tuple[int, int, int, int]:
    """Convert a version string like '5.10.6' into a 4-part Windows file/product tuple."""
    parts = [int(token) for token in re.findall(r"\d+", version)[:4]]
    while len(parts) < 4:
        parts.append(0)
    return (parts[0], parts[1], parts[2], parts[3])


def render_version_info(version: str) -> str:
    """Render a PyInstaller VSVersionInfo script string for IMAGEX.exe."""
    vtuple = normalize_version_tuple(version)
    dotted_4 = f"{vtuple[0]}.{vtuple[1]}.{vtuple[2]}.{vtuple[3]}"
    return f"""# UTF-8
VSVersionInfo(
  ffi=FixedFileInfo(
    filevers={vtuple!r},
    prodvers={vtuple!r},
    mask=0x3f,
    flags=0x0,
    OS=0x40004,
    fileType=0x1,
    subtype=0x0,
    date=(0, 0)
  ),
  kids=[
    StringFileInfo(
      [
        StringTable(
          u'040904B0',
          [
            StringStruct(u'CompanyName', u'IMAGEX'),
            StringStruct(u'FileDescription', u'IMAGEX Media Suite'),
            StringStruct(u'FileVersion', u'{dotted_4}'),
            StringStruct(u'InternalName', u'IMAGEX'),
            StringStruct(u'LegalCopyright', u'Copyright (c) IMAGEX'),
            StringStruct(u'OriginalFilename', u'IMAGEX.exe'),
            StringStruct(u'ProductName', u'IMAGEX'),
            StringStruct(u'ProductVersion', u'{version}')
          ]
        )
      ]
    ),
    VarFileInfo([VarStruct(u'Translation', [1033, 1200])])
  ]
)
"""


def write_version_info(output_path: Path, version: str | None = None) -> str:
    """Generate and write the VSVersionInfo file, returning the resolved version."""
    resolved = version or read_app_version()
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(render_version_info(resolved), encoding="utf-8")
    return resolved


def main() -> int:
    parser = argparse.ArgumentParser(description="Generate Windows version metadata for PyInstaller.")
    parser.add_argument("--output", type=Path, help="Destination path for generated VSVersionInfo file.")
    parser.add_argument("--print-version", action="store_true", help="Print APP_VERSION to stdout.")
    args = parser.parse_args()

    version = read_app_version()
    if args.output:
        write_version_info(args.output, version=version)
    if args.print_version or not args.output:
        print(version)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
