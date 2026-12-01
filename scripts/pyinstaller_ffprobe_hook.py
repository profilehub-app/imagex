"""Make the bundled probe available to existing Windows PATH lookups."""

import os
from pathlib import Path
import sys


if sys.platform == "win32" and getattr(sys, "frozen", False):
    probe_dir = Path(sys._MEIPASS) / "media-tools"
    if (probe_dir / "ffprobe.exe").is_file():
        existing_path = os.environ.get("PATH", "")
        os.environ["PATH"] = str(probe_dir) + (os.pathsep + existing_path if existing_path else "")
