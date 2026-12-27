#!/usr/bin/env python3
"""Deterministic Context & Harness Guardrails for ImageX (Phase 1).

Pure Python 3 standard library, Windows 11 compatible, non-destructive.
Checks:
  1. Link & local path integrity in AGENTS*.md and docs/architecture/*.md
  2. Context size budgets (root AGENTS*.md <= 150 lines, scoped <= 80 lines)
  3. Capability drift warning for new critical-layer files
  4. Diff-aware syntax/type validation (py_compile to temp dir + optional ruff/mypy + tsc)
  5. Secret, forbidden filename, and personal absolute path leak checks
  6. Forbidden third-party source-name leakage check (docs, website, new diffs, and --commit-msg)
"""

from __future__ import annotations

import argparse
import base64
import glob
import os
import py_compile
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Iterable

REPO_ROOT = Path(__file__).resolve().parent.parent

ROOT_AGENTS_BUDGET = 150
SCOPED_AGENTS_BUDGET = 80

ARCH_DOCS = [
    "docs/architecture/CAPABILITY_INDEX.md",
    "docs/architecture/INVARIANTS_AND_ADRS.md",
    "docs/architecture/REGRESSION_TEST_ROADMAP.md",
]

GUARDRAIL_SCRIPTS = [
    "scripts/verify_ai_guardrails.py",
    "scripts/install_git_hooks.py",
]

PRUNE_DIRS = {
    ".git",
    "node_modules",
    "dist",
    "build",
    ".pytest_cache",
    "__pycache__",
    "venv",
    ".venv",
    "data",
    "Microsoft",
}

KNOWN_PREFIXES = (
    "src/",
    "frontend-mobile-preview/",
    "docs/",
    "scripts/",
    "tests/",
    "android-app/",
    "chrome-x-connector/",
    "installer/",
    "website/",
    "config/",
    ".github/",
    ".cursor/",
    ".windsurf/",
    ".agents/",
)

KNOWN_ROOT_FILES = {
    "AGENTS.md",
    "AGENTS.context.md",
    "GEMINI.md",
    "CLAUDE.md",
    "PROJECT_RULES.md",
    "DESIGN.md",
    "UX-CONTRACT.md",
    "README.md",
    "requirements.txt",
    "requirements-build.txt",
    "pytest.ini",
    "imagex-build.spec",
    "test_and_build.bat",
    "test_and_build.sh",
    "build_frontend.bat",
    "build_executable.bat",
    "build_installer.bat",
    "build_installer_with_adapters.bat",
    "build_apk.bat",
    "start_server.bat",
    "start_server.sh",
    "start_all.bat",
    "start_cloudflare_tunnel.bat",
    "allow_firewall.bat",
}

RUNTIME_IGNORED_PREFIXES = (
    "data/",
    "metadata/",
)

CRITICAL_DRIFT_GLOBS = (
    "src/server/*.py",
    "src/server/music_sources/*.py",
    "src/core/*.py",
    "frontend-mobile-preview/src/services/*.ts",
    "frontend-mobile-preview/src/hooks/*.ts",
    "frontend-mobile-preview/src/store/*.ts",
)

FORBIDDEN_PATH_PATTERNS = (
    re.compile(r"(^|/)\.env(\.[^/]+)?$", re.IGNORECASE),
    re.compile(r"\.(pem|key)$", re.IGNORECASE),
    re.compile(r"(^|/)(domain_cookies|pinterest_session|vapid_keys)\.json$", re.IGNORECASE),
    re.compile(r"(^|/)data/.*\.(sqlite3?|db)$", re.IGNORECASE),
    re.compile(r"(^|/)implementation_plan\.md$|(^|/)(PLANO_CORRECAO_|PLANO_NOTIFICACOES_|PLANO_PLAYLISTS_|plano_mestre_|music_plan_|music-plan-).*\.md$", re.IGNORECASE),
)

# Base64-encoded so zero literal third-party brand names appear in this script.
_FORBIDDEN_SOURCE_B64 = (
    "KD9pKVxiKD86cG9ybmh1Ynx4aGFtc3Rlcnx4dmlkZW9zfGVwb3JuZXJ8c3BhbmtiYW5nfHJlZGdpZnN8"
    "cnVsZTM0fGJ1bmtyfGNvb21lcnxrZW1vbm98b25seWZhbnN8c2ltcGNpdHl8cG9ybnBpY3N8cGhuY2Ru"
    "fHhjZG58eGhjZG58eG54eHx5b3Vwb3JufHR1YmU4fGNoYXR1cmJhdGV8c3RyaXBjaGF0fGZhcGVsbG98"
    "ZXJvbWUpXGJ8KD86cG9ybmh1Ynx4aGFtc3Rlcnx4dmlkZW9zfGVwb3JuZXJ8cG9ybnBpY3MpXyg/OmNv"
    "bXxuZXR8b3JnKXwoPzplcG9ybmVyfHBvcm5odWJ8eGhhbXN0ZXJ8eHZpZGVvc3xwb3JucGljcylcLig/"
    "OmNvbXxuZXR8b3JnKQ=="
)
_FORBIDDEN_SOURCE_RE = re.compile(base64.b64decode(_FORBIDDEN_SOURCE_B64).decode("utf-8"))

_ALWAYS_NEUTRAL_PREFIXES = (
    "docs/architecture/",
    "docs/release-notes-v6.6",
    "website/",
    ".agents/rules/",
)
_ALWAYS_NEUTRAL_FILES = {
    "README.md",
    "PROJECT_RULES.md",
    "AGENTS.md",
    "AGENTS.context.md",
    "GEMINI.md",
    "CLAUDE.md",
    ".github/copilot-instructions.md",
    ".cursor/rules/imagex-guardrails.mdc",
    ".windsurf/rules/imagex-guardrails.md",
}


def _is_always_neutral_path(norm: str) -> bool:
    if norm.lower().endswith(".md"):
        return True
    if norm in _ALWAYS_NEUTRAL_FILES:
        return True
    return norm.startswith(_ALWAYS_NEUTRAL_PREFIXES)


def _added_diff_lines(norm: str) -> list[tuple[int, str]] | None:
    """Return (lineno, text) for added/modified lines in staged or working diff, or None if unavailable."""
    for cmd in (
        ["git", "diff", "--cached", "-U0", "--", norm],
        ["git", "diff", "-U0", "--", norm],
    ):
        proc = subprocess.run(
            cmd,
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        if proc.returncode == 0 and proc.stdout.strip():
            hits: list[tuple[int, str]] = []
            lineno = 0
            for raw_line in proc.stdout.splitlines():
                if raw_line.startswith("@@"):
                    m = re.search(r"\+(\d+)", raw_line)
                    lineno = int(m.group(1)) if m else 0
                elif raw_line.startswith("+") and not raw_line.startswith("+++"):
                    hits.append((lineno, raw_line[1:]))
                    lineno += 1
            return hits
    return None


def check_source_name_leaks(target_paths: list[str], *, docs_mode: bool = False) -> tuple[str, list[str], int]:
    findings: list[str] = []
    scanned = 0
    for rel in target_paths:
        norm = rel.replace("\\", "/")
        abs_path = REPO_ROOT / norm
        if not abs_path.is_file():
            continue
        if _FORBIDDEN_SOURCE_RE.search(Path(norm).name) and not docs_mode:
            added = _added_diff_lines(norm)
            if added is not None:
                # Only block newly added files (untracked / git status A)
                st = subprocess.run(
                    ["git", "status", "--porcelain", "--", norm],
                    cwd=str(REPO_ROOT),
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                )
                if st.stdout.strip().startswith(("??", "A ")):
                    findings.append(f"{norm}: forbidden source name in new filename")
        try:
            raw = abs_path.read_bytes()
        except OSError:
            continue
        if len(raw) > 2_000_000 or _is_binary_bytes(raw[:4096]):
            continue
        if _is_always_neutral_path(norm):
            scanned += 1
            text = raw.decode("utf-8", errors="replace")
            for lineno, line in enumerate(text.splitlines(), start=1):
                if _FORBIDDEN_SOURCE_RE.search(line):
                    findings.append(f"{norm}:{lineno} [forbidden source name in doc/website]")
        elif not docs_mode:
            added = _added_diff_lines(norm)
            if added is None:
                continue
            scanned += 1
            for lineno, line in added:
                if _FORBIDDEN_SOURCE_RE.search(line):
                    findings.append(f"{norm}:{lineno} [forbidden source name in added/modified line]")
    return ("FAIL" if findings else "PASS"), findings, scanned


def check_commit_msg_file(msg_path: str) -> int:
    path = Path(msg_path)
    if not path.is_file():
        print(f"[FAIL] Commit message file not found: {msg_path}", file=sys.stderr)
        return 1
    text = path.read_text(encoding="utf-8", errors="replace")
    bad_lines = []
    for lineno, line in enumerate(text.splitlines(), start=1):
        if line.lstrip().startswith("#"):
            continue
        if _FORBIDDEN_SOURCE_RE.search(line):
            bad_lines.append((lineno, line.strip()))
    if bad_lines:
        print("[FAIL] Check 6 — Source-Name Leakage Guard (commit-msg)", file=sys.stderr)
        print("       Commit message contains forbidden third-party source name(s).", file=sys.stderr)
        for lineno, _line in bad_lines:
            print(f"       line {lineno}: replace specific site name with generic wording (e.g. 'video portals').", file=sys.stderr)
        return 1
    return 0

# Built via concatenation so this script does not false-positive on its own source.
_WIN_USERS_RE = re.compile(r"[A-Za-z]:[/\\]" + "Users" + r"[/\\][^/\\\s`\"'<>]+")
_MAC_USERS_RE = re.compile(r"/" + "Users" + r"/[A-Za-z0-9._-]+/")
_LINUX_HOME_RE = re.compile(r"/" + "home" + r"/[A-Za-z0-9._-]+/")

SECRET_PATTERNS = [
    ("aws_access_key", re.compile("AKIA" + "[0-9A-Z]{16}")),
    ("github_pat", re.compile("gh[pousr]_" + "[A-Za-z0-9]{36,}")),
    ("google_api_key", re.compile("AIza" + "[0-9A-Za-z_-]{35}")),
    ("openai_like_key", re.compile(r"\b" + "sk-" + r"[A-Za-z0-9_-]{32,}\b")),
    ("private_key_block", re.compile("-----BEGIN " + "(?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----")),
    ("windows_user_path", _WIN_USERS_RE),
    ("macos_user_path", _MAC_USERS_RE),
    ("linux_home_path", _LINUX_HOME_RE),
]

MD_LINK_RE = re.compile(r"\[[^\]]*\]\(([^)]+)\)")
CODE_SPAN_RE = re.compile(r"`([^`\n]+)`")

SKIP_TOKEN_PREFIXES = (
    "http://",
    "https://",
    "imagex://",
    "mailto:",
    "data:",
    "idb-cover:",
    "#",
    "/api/",
    "/ws/",
    "/assets/",
    "/index.html",
    "/manifest.webmanifest",
    "/icon-",
    "/#/",
    "/",
)

# Known extension hints for bare filenames inside backticks inside scoped docs (not checked as full paths unless prefixed).
KNOWN_FILE_EXTS = (
    ".py",
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".cjs",
    ".mjs",
    ".json",
    ".md",
    ".css",
    ".html",
    ".bat",
    ".sh",
    ".ps1",
    ".kt",
    ".kts",
    ".yml",
    ".yaml",
    ".spec",
    ".iss",
    ".ini",
    ".txt",
    ".webmanifest",
)


def _configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def _rel_posix(path: Path) -> str:
    try:
        return path.resolve().relative_to(REPO_ROOT).as_posix()
    except ValueError:
        return path.as_posix()


def _discover_agents_files() -> list[Path]:
    found: list[Path] = []
    for root, dirs, files in os.walk(REPO_ROOT):
        dirs[:] = sorted(d for d in dirs if d not in PRUNE_DIRS)
        rel_root = Path(root).resolve().relative_to(REPO_ROOT)
        # Skip android-app/build and nested generated dirs
        if len(rel_root.parts) >= 2 and rel_root.parts[0] == "android-app" and "build" in rel_root.parts:
            dirs[:] = []
            continue
        for fname in sorted(files):
            if fname in {"AGENTS.md", "AGENTS.context.md"}:
                found.append(Path(root) / fname)
    # Deduplicate and sort deterministically
    unique = {p.resolve() for p in found}
    return sorted(unique, key=lambda p: _rel_posix(p).lower())


BRIDGE_DOCS = [
    "GEMINI.md",
    "CLAUDE.md",
    ".github/copilot-instructions.md",
    ".cursor/rules/imagex-guardrails.mdc",
    ".windsurf/rules/imagex-guardrails.md",
    ".agents/rules/imagex-guardrails.md",
]


def _discover_bridge_files() -> list[Path]:
    found: list[Path] = []
    for rel in BRIDGE_DOCS:
        candidate = REPO_ROOT / rel
        if candidate.exists():
            found.append(candidate)
    return found


def _discover_context_docs() -> list[Path]:
    docs = _discover_agents_files() + _discover_bridge_files()
    for rel in ARCH_DOCS:
        candidate = REPO_ROOT / rel
        if candidate.exists():
            docs.append(candidate)
    seen: set[Path] = set()
    ordered: list[Path] = []
    for doc in docs:
        rp = doc.resolve()
        if rp not in seen:
            seen.add(rp)
            ordered.append(doc)
    return ordered


def _strip_fragment_and_line(raw: str) -> str:
    token = raw.strip().strip('"').strip("'")
    if "#" in token:
        token = token.split("#", 1)[0]
    # Remove trailing :line or :start-end
    token = re.sub(r":\d+(?:-\d+)?$", "", token)
    return token.strip()


def _looks_like_repo_path(token: str, is_md_link: bool) -> bool:
    if not token:
        return False
    if any(ch in token for ch in ("<", ">", " ", "\t", "|", ";", "{", "}", "→")):
        return False
    if ".." in token and not is_md_link:
        return False
    if "..." in token or "…" in token:
        return False
    if token.startswith(SKIP_TOKEN_PREFIXES):
        return False
    if token.startswith("http") and "://" in token:
        return False
    if is_md_link:
        return True
    norm = token.replace("\\", "/")
    if norm.startswith(RUNTIME_IGNORED_PREFIXES):
        return False
    if norm in KNOWN_ROOT_FILES:
        return True
    if norm.startswith(KNOWN_PREFIXES):
        # Ignore shell commands that happen to start with scripts/ followed by flags? (spaces already filtered)
        return True
    return False


def _path_exists_for_doc(token: str, doc: Path, is_md_link: bool) -> bool:
    norm = token.replace("\\", "/")
    if norm.startswith(RUNTIME_IGNORED_PREFIXES):
        return True

    allow_legacy_root_shorthand = doc.resolve() == (REPO_ROOT / "AGENTS.md").resolve()

    if is_md_link:
        candidate = (doc.parent / norm).resolve()
        if candidate.exists():
            return True
        if allow_legacy_root_shorthand and norm.startswith("src/"):
            return (REPO_ROOT / "frontend-mobile-preview" / norm).exists()
        return False

    if "*" in norm or "?" in norm:
        pattern = str(REPO_ROOT / norm)
        matches = glob.glob(pattern, recursive=True)
        if matches:
            return True
        if allow_legacy_root_shorthand and norm.startswith("src/"):
            return bool(glob.glob(str(REPO_ROOT / "frontend-mobile-preview" / norm), recursive=True))
        return False

    abs_target = REPO_ROOT / norm.rstrip("/")
    if abs_target.exists():
        return True
    if allow_legacy_root_shorthand and norm.startswith("src/"):
        return (REPO_ROOT / "frontend-mobile-preview" / norm.rstrip("/")).exists()
    return False


def _extract_tokens(text: str) -> Iterable[tuple[str, bool, int]]:
    for lineno, line in enumerate(text.splitlines(), start=1):
        # Check Markdown links
        for match in MD_LINK_RE.finditer(line):
            raw = match.group(1).strip()
            # Drop optional markdown link title
            if " " in raw:
                raw = raw.split(" ", 1)[0]
            yield raw, True, lineno
        # Check inline code spans
        for match in CODE_SPAN_RE.finditer(line):
            span = match.group(1).strip()
            yield span, False, lineno


def check_links_and_paths(docs: list[Path], verbose: bool = False) -> tuple[str, list[str], int]:
    broken: list[str] = []
    checked_count = 0
    for doc in docs:
        doc_rel = _rel_posix(doc)
        text = doc.read_text(encoding="utf-8", errors="replace")
        seen_on_doc: set[tuple[str, bool]] = set()
        for raw, is_md_link, lineno in _extract_tokens(text):
            cleaned = _strip_fragment_and_line(raw)
            if not _looks_like_repo_path(cleaned, is_md_link):
                continue
            key = (cleaned, is_md_link)
            if key in seen_on_doc:
                continue
            seen_on_doc.add(key)
            checked_count += 1
            if not _path_exists_for_doc(cleaned, doc, is_md_link):
                broken.append(f"{doc_rel}:{lineno} -> {cleaned}")
            elif verbose:
                print(f"    [ok] {doc_rel}:{lineno} -> {cleaned}")
    status = "FAIL" if broken else "PASS"
    return status, broken, checked_count


def check_context_budgets(agents_files: list[Path]) -> tuple[str, list[str], list[str]]:
    details: list[str] = []
    failures: list[str] = []
    for path in agents_files:
        rel = _rel_posix(path)
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        count = len(lines)
        is_root = path.parent.resolve() == REPO_ROOT.resolve()
        budget = ROOT_AGENTS_BUDGET if is_root else SCOPED_AGENTS_BUDGET
        ok = count <= budget
        tag = "OK" if ok else "OVER"
        details.append(f"{rel}: {count}/{budget} lines [{tag}]")
        if not ok:
            failures.append(f"{rel} has {count} lines (max {budget})")
    status = "FAIL" if failures else "PASS"
    return status, failures, details


def _git_status_paths() -> list[tuple[str, str]]:
    try:
        proc = subprocess.run(
            ["git", "status", "--porcelain", "-uall"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
        )
    except Exception:
        return []
    if proc.returncode != 0:
        return []
    items: list[tuple[str, str]] = []
    for line in proc.stdout.splitlines():
        if len(line) < 4:
            continue
        code = line[:2]
        raw_path = line[3:].strip()
        if " -> " in raw_path:
            raw_path = raw_path.split(" -> ", 1)[1].strip()
        raw_path = raw_path.strip('"').replace("\\", "/")
        items.append((code, raw_path))
    return items


def _normalize_scope_paths(raw_paths: list[str]) -> list[str]:
    result: list[str] = []
    seen: set[str] = set()
    for item in raw_paths:
        norm = item.strip().replace("\\", "/")
        p = Path(norm)
        if p.is_absolute():
            try:
                norm = p.resolve().relative_to(REPO_ROOT).as_posix()
            except ValueError:
                pass
        while norm.startswith("./"):
            norm = norm[2:]
        if norm and norm not in seen:
            seen.add(norm)
            result.append(norm)
    return result


def _is_critical_layer_file(rel_posix: str) -> bool:
    for pattern in CRITICAL_DRIFT_GLOBS:
        # Match direct parent glob (no deep recursion into unrelated dirs)
        regex = "^" + re.escape(pattern).replace(r"\*", "[^/]+") + "$"
        if re.match(regex, rel_posix):
            if rel_posix.endswith("/AGENTS.md") or rel_posix.endswith("__init__.py"):
                return False
            return True
    return False


def check_capability_drift(scoped_paths: list[str] | None, strict: bool = False) -> tuple[str, list[str]]:
    if scoped_paths is not None:
        candidates = [p for p in scoped_paths if _is_critical_layer_file(p)]
    else:
        candidates = [
            path
            for code, path in _git_status_paths()
            if ("?" in code or "A" in code) and _is_critical_layer_file(path)
        ]

    if not candidates:
        return "PASS", []

    corpus = ""
    for rel in ("docs/architecture/CAPABILITY_INDEX.md", "docs/architecture/INVARIANTS_AND_ADRS.md"):
        doc = REPO_ROOT / rel
        if doc.exists():
            corpus += "\n" + doc.read_text(encoding="utf-8", errors="replace")

    unindexed: list[str] = []
    for rel in sorted(set(candidates)):
        basename = Path(rel).name
        if rel not in corpus and basename not in corpus:
            unindexed.append(f"Unindexed critical-layer file: {rel}")

    if not unindexed:
        return "PASS", []
    return ("FAIL" if strict else "WARN"), unindexed


def check_syntax_and_types(scoped_paths: list[str]) -> tuple[str, list[str], list[str]]:
    errors: list[str] = []
    notes: list[str] = []

    py_files = [
        rel
        for rel in scoped_paths
        if rel.endswith(".py") and (REPO_ROOT / rel).is_file()
    ]
    ts_files = [
        rel
        for rel in scoped_paths
        if rel.startswith("frontend-mobile-preview/src/")
        and rel.endswith((".ts", ".tsx"))
        and (REPO_ROOT / rel).is_file()
    ]

    if py_files:
        with tempfile.TemporaryDirectory(prefix="imagex_guardrails_pyc_") as tmpdir:
            for idx, rel in enumerate(py_files):
                abs_path = REPO_ROOT / rel
                cfile = Path(tmpdir) / f"{idx}_{abs_path.stem}.pyc"
                try:
                    py_compile.compile(str(abs_path), cfile=str(cfile), doraise=True)
                except py_compile.PyCompileError as exc:
                    errors.append(f"py_compile failed: {rel}: {exc.msg}")
        notes.append(f"py_compile checked {len(py_files)} Python file(s) (temp dir, zero __pycache__)")

        for tool, args in (("ruff", ["check"]), ("mypy", [])):
            exe = shutil.which(tool)
            if exe:
                proc = subprocess.run(
                    [exe, *args, *py_files],
                    cwd=str(REPO_ROOT),
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=60,
                )
                if proc.returncode != 0:
                    errors.append(f"{tool} reported issues:\n{proc.stdout.strip() or proc.stderr.strip()}")
                else:
                    notes.append(f"{tool} passed on {len(py_files)} Python file(s)")
            else:
                notes.append(f"{tool} not installed (skipped)")

    if ts_files:
        tsc_bin = REPO_ROOT / "frontend-mobile-preview" / "node_modules" / "typescript" / "bin" / "tsc"
        tsconfig = REPO_ROOT / "frontend-mobile-preview" / "tsconfig.json"
        if tsc_bin.exists() and tsconfig.exists() and shutil.which("node"):
            proc = subprocess.run(
                ["node", str(tsc_bin), "--noEmit", "--project", str(tsconfig)],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=120,
            )
            if proc.returncode == 0:
                notes.append(f"tsc --noEmit passed (covers {len(ts_files)} scoped TS/TSX file(s))")
            else:
                output = (proc.stdout + "\n" + proc.stderr).splitlines()
                scoped_suffixes = tuple(p.replace("frontend-mobile-preview/", "") for p in ts_files)
                scoped_hits = [
                    line for line in output if any(suf in line.replace("\\", "/") for suf in scoped_suffixes)
                ]
                if scoped_hits:
                    errors.append("tsc errors in scoped file(s):\n" + "\n".join(scoped_hits[:20]))
                else:
                    notes.append("tsc reported pre-existing legacy errors outside scoped files (non-blocking)")
        else:
            notes.append("TypeScript/node not available (skipped)")

    if not py_files and not ts_files:
        notes.append("No Python or TS/TSX files in scope")

    return ("FAIL" if errors else "PASS"), errors, notes


def _is_binary_bytes(sample: bytes) -> bool:
    return b"\x00" in sample


def check_secrets_and_leaks(target_paths: list[str]) -> tuple[str, list[str], int]:
    findings: list[str] = []
    scanned = 0
    for rel in target_paths:
        norm = rel.replace("\\", "/")
        for pat in FORBIDDEN_PATH_PATTERNS:
            if pat.search(norm):
                findings.append(f"Forbidden filename in scope: {norm}")
                break
        abs_path = REPO_ROOT / norm
        if not abs_path.is_file():
            continue
        try:
            raw = abs_path.read_bytes()
        except OSError:
            continue
        if len(raw) > 2_000_000 or _is_binary_bytes(raw[:4096]):
            continue
        scanned += 1
        text = raw.decode("utf-8", errors="replace")
        for lineno, line in enumerate(text.splitlines(), start=1):
            for label, regex in SECRET_PATTERNS:
                if regex.search(line):
                    findings.append(f"{norm}:{lineno} [{label}]")
    return ("FAIL" if findings else "PASS"), findings, scanned


def _print_section(title: str, status: str, lines: list[str] | None = None) -> None:
    print(f"[{status}] {title}")
    for line in lines or []:
        print(f"       {line}")


def main(argv: list[str] | None = None) -> int:
    _configure_stdio()
    parser = argparse.ArgumentParser(description="IMAGEX deterministic AI guardrails checker (Phase 1)")
    parser.add_argument("--docs-only", action="store_true", help="Run checks on context/architecture docs and guardrail scripts only")
    parser.add_argument("--paths", nargs="*", default=None, help="Restrict diff-aware checks to these repo-relative paths")
    parser.add_argument("--commit-msg", default=None, help="Validate a commit message file for forbidden source names")
    parser.add_argument("--strict-drift", action="store_true", help="Fail instead of warning on unindexed critical-layer files")
    parser.add_argument("--verbose", action="store_true", help="Print every checked path")
    args = parser.parse_args(argv)

    if args.commit_msg is not None:
        return check_commit_msg_file(args.commit_msg)

    print("=== IMAGEX AI Guardrails Verification ===")
    print(f"Root: {REPO_ROOT.name} | Mode: {'docs-only' if args.docs_only else ('paths' if args.paths is not None else 'default')}")

    agents_files = _discover_agents_files()
    context_docs = _discover_context_docs()

    any_fail = False

    # Check 1 — Link & path integrity
    c1_status, c1_broken, c1_count = check_links_and_paths(context_docs, verbose=args.verbose)
    c1_lines = [f"Docs checked: {len(context_docs)} | References verified: {c1_count}"]
    c1_lines.extend(c1_broken[:40])
    if len(c1_broken) > 40:
        c1_lines.append(f"... and {len(c1_broken) - 40} more broken reference(s)")
    _print_section("Check 1 — Link & Path Integrity", c1_status, c1_lines)
    any_fail |= c1_status == "FAIL"

    # Check 2 — Context size budgets
    c2_status, c2_failures, c2_details = check_context_budgets(agents_files)
    _print_section("Check 2 — Context Size Budgets", c2_status, c2_details + c2_failures)
    any_fail |= c2_status == "FAIL"

    # Determine scope for Checks 3, 4, 5
    scoped_paths: list[str] | None
    if args.docs_only:
        scoped_paths = None
        doc_and_script_paths = [_rel_posix(p) for p in context_docs] + [
            rel for rel in GUARDRAIL_SCRIPTS if (REPO_ROOT / rel).is_file()
        ]
        # Check 3 & 4 skipped in --docs-only
        _print_section("Check 3 — Capability Drift", "SKIP", ["Skipped in --docs-only mode"])
        _print_section("Check 4 — Syntax & Types (Diff-Aware)", "SKIP", ["Skipped in --docs-only mode"])
        # Check 5 on context docs + guardrail scripts
        c5_status, c5_findings, c5_scanned = check_secrets_and_leaks(sorted(set(doc_and_script_paths)))
        _print_section(
            "Check 5 — Secrets & Personal Paths",
            c5_status,
            [f"Files scanned: {c5_scanned}"] + c5_findings,
        )
        any_fail |= c5_status == "FAIL"

        # Check 6 — Source-Name Leakage Guard
        neutral_targets = sorted(
            set(
                [_rel_posix(p) for p in context_docs]
                + [
                    rel for rel in ("README.md", "PROJECT_RULES.md", "website/index.html", "website/lib.mjs", "website/app.js", "website/privacy.html")
                    if (REPO_ROOT / rel).is_file()
                ]
                + [_rel_posix(p) for p in (REPO_ROOT / "docs").glob("release-notes-v6.6*.md")]
            )
        )
        c6_status, c6_findings, c6_scanned = check_source_name_leaks(neutral_targets, docs_mode=True)
        _print_section(
            "Check 6 — Source-Name Leakage Guard",
            c6_status,
            [f"Files scanned: {c6_scanned}"] + c6_findings,
        )
        any_fail |= c6_status == "FAIL"
    else:
        if args.paths is not None:
            scoped_paths = _normalize_scope_paths(args.paths)
        else:
            scoped_paths = _normalize_scope_paths([p for code, p in _git_status_paths() if "D" not in code])

        c3_status, c3_findings = check_capability_drift(scoped_paths, strict=args.strict_drift)
        c3_lines = c3_findings if c3_findings else ["No unindexed new critical-layer files"]
        _print_section("Check 3 — Capability Drift", c3_status, c3_lines)
        any_fail |= c3_status == "FAIL"

        c4_status, c4_errors, c4_notes = check_syntax_and_types(scoped_paths)
        _print_section("Check 4 — Syntax & Types (Diff-Aware)", c4_status, c4_notes + c4_errors)
        any_fail |= c4_status == "FAIL"

        c5_targets = sorted(
            set(scoped_paths + [_rel_posix(p) for p in context_docs] + [r for r in GUARDRAIL_SCRIPTS if (REPO_ROOT / r).is_file()])
        )
        c5_status, c5_findings, c5_scanned = check_secrets_and_leaks(c5_targets)
        _print_section(
            "Check 5 — Secrets & Personal Paths",
            c5_status,
            [f"Files scanned: {c5_scanned}"] + c5_findings,
        )
        any_fail |= c5_status == "FAIL"

        c6_status, c6_findings, c6_scanned = check_source_name_leaks(c5_targets, docs_mode=False)
        _print_section(
            "Check 6 — Source-Name Leakage Guard",
            c6_status,
            [f"Files scanned: {c6_scanned}"] + c6_findings,
        )
        any_fail |= c6_status == "FAIL"

    overall = "FAIL" if any_fail else "PASS"
    print(f"=== OVERALL: {overall} (exit {1 if any_fail else 0}) ===")
    return 1 if any_fail else 0


if __name__ == "__main__":
    sys.exit(main())
