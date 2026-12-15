"""Make the bundled media-tools (ffmpeg/ffprobe) available to existing Windows PATH lookups."""

import os
from pathlib import Path
import sys


if sys.platform == "win32" and getattr(sys, "frozen", False):
    probe_dir = Path(sys._MEIPASS) / "media-tools"
    if (probe_dir / "ffmpeg.exe").is_file() or (probe_dir / "ffprobe.exe").is_file():
        existing_path = os.environ.get("PATH", "")
        parts = existing_path.split(os.pathsep) if existing_path else []
        if str(probe_dir) not in parts:
            os.environ["PATH"] = str(probe_dir) + (os.pathsep + existing_path if existing_path else "")
