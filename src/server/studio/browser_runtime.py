"""IMAGEX Studio wrapper over src.browser.provisioning (FOR-03 / IND-09).

Delegates Playwright Chromium environment configuration and readiness checks
directly to ``src.browser.provisioning`` without duplicating any download or
installation logic.
"""
from __future__ import annotations

import os
from typing import Any

from src.browser import provisioning as browser_provisioning


def get_studio_browser_status() -> dict[str, Any]:
    """Return the current Playwright browser provisioning status without side effects."""
    snap = browser_provisioning.snapshot()
    return {
        "managed": bool(browser_provisioning.is_managed()),
        "phase": snap.get("phase", "unknown"),
        "browsers_path": os.environ.get("PLAYWRIGHT_BROWSERS_PATH", ""),
        "nodejs_path": os.environ.get("PLAYWRIGHT_NODEJS_PATH", ""),
    }


def configure_studio_browser_env() -> dict[str, Any]:
    """Configure bundled/private Playwright env vars via src.browser.provisioning.configure()."""
    browser_provisioning.configure()
    return get_studio_browser_status()


def prepare_studio_browser(*, retry: bool = False) -> dict[str, Any]:
    """Ensure environment is configured and trigger background headless browser preparation."""
    browser_provisioning.configure()
    snap = browser_provisioning.prepare(retry=retry)
    return {
        "managed": bool(browser_provisioning.is_managed()),
        "phase": snap.get("phase", "unknown"),
        "browsers_path": os.environ.get("PLAYWRIGHT_BROWSERS_PATH", ""),
        "nodejs_path": os.environ.get("PLAYWRIGHT_NODEJS_PATH", ""),
    }


async def ensure_studio_headless_browser(*, wait: bool = False) -> dict[str, Any]:
    """Configure Playwright env and ensure headless Chromium is available for Studio export."""
    browser_provisioning.configure()
    await browser_provisioning.require_browser(headless=True, wait=wait)
    return get_studio_browser_status()
