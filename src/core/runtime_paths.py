"""Shared writable base-directory resolution for source checkouts and PyInstaller executables."""
from __future__ import annotations

import os
from pathlib import Path
import sys

INSTALLED_MARKER_FILENAME = ".imagex-installed"
WINDOWS_APP_USER_MODEL_ID = "IMAGEX.MediaSuite.Desktop"


def is_installed_app() -> bool:
    """Return True when running from an installed desktop directory rather than a portable binary."""
    if not getattr(sys, "frozen", False):
        return False
    try:
        exe_dir = Path(sys.executable).resolve().parent
        return (exe_dir / INSTALLED_MARKER_FILENAME).is_file()
    except OSError:
        return False


def get_installed_data_dir() -> Path:
    """Return the per-user writable data directory for installed IMAGEX builds."""
    if sys.platform == "win32" or os.name == "nt":
        local_app_data = os.environ.get("LOCALAPPDATA")
        base = Path(local_app_data) if local_app_data else (Path.home() / "AppData" / "Local")
        return (base / "IMAGEX").resolve()
    xdg_data_home = os.environ.get("XDG_DATA_HOME")
    base = Path(xdg_data_home) if xdg_data_home else (Path.home() / ".local" / "share")
    return (base / "IMAGEX").resolve()


def get_app_base_dir() -> Path:
    """Return the writable application root directory.

    Resolution order:
    1. Explicit ``IMAGEX_DATA_DIR`` environment variable override.
    2. Installed desktop build (marked by ``.imagex-installed`` next to the executable):
       uses the per-user ``%LOCALAPPDATA%\\IMAGEX`` folder so program binaries stay
       separate from persistent user data.
    3. Portable frozen PyInstaller executable: returns the executable's directory
       (or its parent if inside a ``dist/`` folder).
    4. Source checkout: returns the repository root.
    """
    override = (os.environ.get("IMAGEX_DATA_DIR") or "").strip()
    if override:
        target = Path(override).expanduser().resolve()
        if getattr(sys, "frozen", False):
            target.mkdir(parents=True, exist_ok=True)
        return target

    if is_installed_app():
        target = get_installed_data_dir()
        target.mkdir(parents=True, exist_ok=True)
        return target

    if getattr(sys, "frozen", False):
        base = Path(sys.executable).resolve().parent
        if base.name.lower() == "dist":
            base = base.parent
        return base
    return Path(__file__).resolve().parents[2]
