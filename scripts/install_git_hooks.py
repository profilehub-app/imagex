#!/usr/bin/env python3
"""Optional managed pre-commit Git hook installer for IMAGEX AI Guardrails.

Pure Python 3 standard library, Windows 11 compatible.
NOTE: This script is NOT executed automatically during Phase 1.
Run manually when ready:
  python scripts/install_git_hooks.py --status
  python scripts/install_git_hooks.py --install [--mode staged|docs-only]
  python scripts/install_git_hooks.py --uninstall
"""

from __future__ import annotations

import argparse
import os
import stat
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
MANAGED_MARKER = "# IMAGEX-AI-GUARDRAILS-MANAGED-HOOK"


def _resolve_hooks_dir() -> Path:
    proc = subprocess.run(
        ["git", "rev-parse", "--git-path", "hooks"],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=True,
    )
    raw = proc.stdout.strip()
    path = Path(raw)
    if not path.is_absolute():
        path = (REPO_ROOT / path).resolve()
    return path


def _build_hook_content(mode: str) -> str:
    if mode == "docs-only":
        body = (
            "python scripts/verify_ai_guardrails.py --docs-only\n"
        )
    else:
        body = (
            "STAGED=$(git diff --cached --name-only --diff-filter=ACMR)\n"
            'if [ -z "$STAGED" ]; then\n'
            "  python scripts/verify_ai_guardrails.py --docs-only\n"
            "else\n"
            "  python scripts/verify_ai_guardrails.py --paths $STAGED\n"
            "fi\n"
        )
    return (
        "#!/bin/sh\n"
        f"{MANAGED_MARKER}\n"
        f"# mode={mode}\n"
        "set -e\n"
        f"{body}"
    )


def _build_commit_msg_hook_content() -> str:
    return (
        "#!/bin/sh\n"
        f"{MANAGED_MARKER}\n"
        "# commit-msg source-name leakage guard\n"
        "set -e\n"
        'python scripts/verify_ai_guardrails.py --commit-msg "$1"\n'
    )


def _hook_is_managed(hook_path: Path) -> bool:
    if not hook_path.is_file():
        return False
    try:
        return MANAGED_MARKER in hook_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return False


def _cmd_status(hook_path: Path) -> int:
    if not hook_path.exists():
        print(f"STATUS: NOT_INSTALLED ({hook_path})")
        return 0
    if _hook_is_managed(hook_path):
        print(f"STATUS: INSTALLED_MANAGED ({hook_path})")
        return 0
    print(f"STATUS: EXISTING_UNMANAGED_HOOK ({hook_path})")
    return 0


def _cmd_install(hook_path: Path, mode: str, force: bool) -> int:
    if hook_path.exists() and not _hook_is_managed(hook_path) and not force:
        print(
            f"REFUSED: An unmanaged pre-commit hook already exists at {hook_path}. "
            "Pass --force to overwrite it.",
            file=sys.stderr,
        )
        return 1
    hook_path.parent.mkdir(parents=True, exist_ok=True)
    hook_path.write_text(_build_hook_content(mode), encoding="utf-8", newline="\n")
    commit_msg_hook = hook_path.parent / "commit-msg"
    if commit_msg_hook.exists() and not _hook_is_managed(commit_msg_hook) and not force:
        print(
            f"REFUSED: An unmanaged commit-msg hook already exists at {commit_msg_hook}. "
            "Pass --force to overwrite it.",
            file=sys.stderr,
        )
        return 1
    commit_msg_hook.write_text(_build_commit_msg_hook_content(), encoding="utf-8", newline="\n")
    for hp in (hook_path, commit_msg_hook):
        try:
            current = os.stat(hp).st_mode
            os.chmod(hp, current | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
        except OSError:
            pass
    print(f"INSTALLED: Managed pre-commit ({mode}) and commit-msg hooks in {hook_path.parent}")
    return 0


def _cmd_uninstall(hook_path: Path) -> int:
    if not hook_path.exists():
        print("UNINSTALL: No pre-commit hook installed (nothing to do).")
        return 0
    if not _hook_is_managed(hook_path):
        print(
            f"REFUSED: Existing hook at {hook_path} is not managed by IMAGEX AI Guardrails.",
            file=sys.stderr,
        )
        return 1
    hook_path.unlink()
    commit_msg_hook = hook_path.parent / "commit-msg"
    if commit_msg_hook.exists() and _hook_is_managed(commit_msg_hook):
        commit_msg_hook.unlink()
    print(f"UNINSTALLED: Removed managed pre-commit and commit-msg hooks from {hook_path.parent}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Install/remove optional IMAGEX AI Guardrails pre-commit hook")
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--status", action="store_true", help="Show current hook status")
    action.add_argument("--install", action="store_true", help="Install the managed pre-commit hook")
    action.add_argument("--uninstall", action="store_true", help="Remove the managed pre-commit hook")
    parser.add_argument(
        "--mode",
        choices=("staged", "docs-only"),
        default="staged",
        help="Verification mode for the hook (default: staged)",
    )
    parser.add_argument("--force", action="store_true", help="Overwrite an existing unmanaged hook on --install")
    args = parser.parse_args(argv)

    hooks_dir = _resolve_hooks_dir()
    hook_path = hooks_dir / "pre-commit"

    if args.status:
        return _cmd_status(hook_path)
    if args.install:
        return _cmd_install(hook_path, args.mode, args.force)
    return _cmd_uninstall(hook_path)


if __name__ == "__main__":
    sys.exit(main())
