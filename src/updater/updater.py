"""
IMAGEX Auto-Update Engine
Provides automatic GitHub release discovery, semver comparison,
and one-click autonomous updates for BOTH:
1. Source / Git Clone repositories (git pull + npm run build)
2. Standalone Windows Executables (.exe / PyInstaller)
"""

import os
import sys
import re
import json
import time
import shutil
import logging
import threading
import subprocess
import urllib.request
import urllib.error
import ssl
import tempfile
import struct
from typing import Dict, Any, Optional, Tuple

try:
    import certifi
except ImportError:  # pragma: no cover - fallback only if certifi missing
    certifi = None

from src.core.runtime_paths import is_installed_app

logger = logging.getLogger("imagex_updater")
if not logger.handlers:
    handler = logging.StreamHandler()
    handler.setFormatter(logging.Formatter("[%(levelname)s] %(asctime)s - updater: %(message)s"))
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)

ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
FRONTEND_DIR = os.path.join(ROOT_DIR, "frontend-mobile-preview")

# Thread safety
_update_lock = threading.Lock()
_cached_check: Optional[Dict[str, Any]] = None
_last_check_time: float = 0.0
_cached_error: Optional[Dict[str, Any]] = None
_last_error_time: float = 0.0
CHECK_CACHE_TTL: float = 900.0  # 15 minutes
NO_UPDATE_CACHE_TTL: float = 120.0  # 2 minutes
ERROR_CACHE_TTL: float = 60.0  # 1 minute backoff on transient failures


def _build_ssl_context() -> ssl.SSLContext:
    """Build a verified HTTPS SSL context preferring certifi's up-to-date CA bundle."""
    if certifi is not None:
        try:
            cafile = certifi.where()
            if cafile and os.path.isfile(cafile):
                return ssl.create_default_context(cafile=cafile)
        except (OSError, ssl.SSLError) as exc:
            logger.debug("Falling back to system SSL certs for updater: %s", exc)
    return ssl.create_default_context()


def _urlopen_https(req: urllib.request.Request, timeout: float):
    """Open an HTTPS request with certifi CAs and one verified fallback to system CAs."""
    try:
        return urllib.request.urlopen(req, timeout=timeout, context=_build_ssl_context())
    except urllib.error.URLError as exc:
        if isinstance(getattr(exc, "reason", None), ssl.SSLCertVerificationError) and certifi is not None:
            return urllib.request.urlopen(req, timeout=timeout, context=ssl.create_default_context())
        raise
    except ssl.SSLCertVerificationError:
        if certifi is not None:
            return urllib.request.urlopen(req, timeout=timeout, context=ssl.create_default_context())
        raise

_update_state: Dict[str, Any] = {
    "status": "idle",       # "idle", "in_progress", "completed", "error"
    "progress": 0,          # 0 to 100
    "step": "",             # current step label
    "message": "",          # user-facing description
    "error": None,
    "logs": []
}


def parse_version(v: str) -> Tuple[int, ...]:
    """Extracts numeric tuple from version strings like 'v5.5.0' or '5.5'."""
    if not v:
        return (0, 0, 0)
    cleaned = re.sub(r'^[^\d]*', '', str(v).strip())
    parts = re.findall(r'\d+', cleaned)
    return tuple(int(p) for p in parts) if parts else (0, 0, 0)


def is_frozen() -> bool:
    """Checks whether the application is running as a compiled standalone executable (PyInstaller)."""
    return getattr(sys, "frozen", False)


DEFAULT_GITHUB_REPO = "profilehub-app/imagex"
_GITHUB_REPO_RE = re.compile(
    r"^[a-zA-Z0-9](?:[a-zA-Z0-9._\-]*[a-zA-Z0-9])?/[a-zA-Z0-9](?:[a-zA-Z0-9._\-]*[a-zA-Z0-9])?$"
)


def get_repo_name() -> str:
    """Extracts GitHub owner/repo from git remote or falls back to default repository."""
    if not is_frozen():
        try:
            out = subprocess.check_output(
                ["git", "remote", "get-url", "origin"],
                cwd=ROOT_DIR,
                text=True,
                stderr=subprocess.DEVNULL,
                timeout=3
            ).strip()
            m = re.search(r'github\.com[:/]([a-zA-Z0-9_\-\.]+)/([a-zA-Z0-9_\-\.]+?)(?:\.git)?$', out)
            if m:
                return f"{m.group(1)}/{m.group(2)}"
        except Exception:
            pass
    env_repo = (os.environ.get("IMAGEX_GITHUB_REPO") or "").strip()
    if (
        env_repo
        and ".." not in env_repo
        and not env_repo.lower().endswith(".git")
        and _GITHUB_REPO_RE.match(env_repo)
    ):
        return env_repo
    return DEFAULT_GITHUB_REPO


def is_git_repo() -> bool:
    """Checks whether the application is running from a valid git clone."""
    return os.path.isdir(os.path.join(ROOT_DIR, ".git"))


def check_for_updates(current_version: str, force: bool = False) -> Dict[str, Any]:
    """
    Checks GitHub Releases API for the latest release.
    Returns release information, comparison with current_version, and asset metadata.
    Results are cached in memory for CHECK_CACHE_TTL seconds unless force=True.
    """
    global _cached_check, _last_check_time, _cached_error, _last_error_time
    now = time.time()

    with _update_lock:
        if not force and _cached_check is not None:
            cache_ttl = CHECK_CACHE_TTL if _cached_check.get("update_available") else NO_UPDATE_CACHE_TTL
            if now - _last_check_time < cache_ttl:
                return dict(_cached_check)
        if not force and _cached_error is not None and (now - _last_error_time) < ERROR_CACHE_TTL:
            return dict(_cached_error)

    repo = get_repo_name()
    api_url = f"https://api.github.com/repos/{repo}/releases/latest"

    headers = {
        "User-Agent": "IMAGEX-App-AutoUpdater",
        "Accept": "application/vnd.github.v3+json"
    }
    github_token = os.environ.get("GITHUB_TOKEN")
    if github_token:
        headers["Authorization"] = f"Bearer {github_token}"

    try:
        req = urllib.request.Request(api_url, headers=headers)
        with _urlopen_https(req, timeout=8) as resp:
            data = json.loads(resp.read().decode("utf-8"))

        latest_tag = data.get("tag_name", "")
        release_name = data.get("name") or latest_tag
        release_notes = data.get("body") or ""
        published_at = data.get("published_at") or ""
        html_url = data.get("html_url") or f"https://github.com/{repo}/releases"

        cur_v = parse_version(current_version)
        lat_v = parse_version(latest_tag)
        update_available = lat_v > cur_v

        # Check for binary .exe and Inno Setup installer assets in the release
        exe_asset_url = None
        exe_asset_name = None
        exe_asset_size = 0
        installer_asset_url = None
        installer_asset_name = None
        installer_asset_size = 0
        first_exe = None
        for asset in data.get("assets", []):
            name = asset.get("name", "")
            lower_name = name.lower()
            if not lower_name.endswith(".exe"):
                continue
            if first_exe is None:
                first_exe = asset
            if "setup" in lower_name or "installer" in lower_name:
                if installer_asset_url is None:
                    installer_asset_url = asset.get("browser_download_url")
                    installer_asset_name = name
                    installer_asset_size = asset.get("size", 0)
            elif exe_asset_url is None:
                exe_asset_url = asset.get("browser_download_url")
                exe_asset_name = name
                exe_asset_size = asset.get("size", 0)
        if exe_asset_url is None and first_exe is not None:
            exe_asset_url = first_exe.get("browser_download_url")
            exe_asset_name = first_exe.get("name")
            exe_asset_size = first_exe.get("size", 0)

        result = {
            "update_available": update_available,
            "current_version": current_version,
            "latest_version": latest_tag,
            "release_name": release_name,
            "release_notes": release_notes,
            "published_at": published_at,
            "html_url": html_url,
            "is_git_repo": is_git_repo(),
            "is_frozen": is_frozen(),
            "is_installed_app": is_installed_app(),
            "has_exe_asset": bool(exe_asset_url),
            "exe_asset_url": exe_asset_url,
            "exe_asset_name": exe_asset_name,
            "exe_asset_size": exe_asset_size,
            "has_installer_asset": bool(installer_asset_url),
            "installer_asset_url": installer_asset_url,
            "installer_asset_name": installer_asset_name,
            "installer_asset_size": installer_asset_size,
            "repository": repo,
            "checked_at": now,
            "error": None
        }

        with _update_lock:
            _cached_check = result
            _last_check_time = now
            _cached_error = None
            _last_error_time = 0.0

        return result

    except urllib.error.HTTPError as e:
        logger.warning(f"GitHub Releases HTTP check failed: {e.code} {e.reason}")
        err_result = {
            "update_available": False,
            "current_version": current_version,
            "latest_version": current_version,
            "release_name": "",
            "release_notes": "",
            "published_at": "",
            "html_url": "",
            "is_git_repo": is_git_repo(),
            "is_frozen": is_frozen(),
            "is_installed_app": is_installed_app(),
            "has_exe_asset": False,
            "has_installer_asset": False,
            "repository": repo,
            "checked_at": now,
            "error": f"HTTP {e.code}: {e.reason}"
        }
        with _update_lock:
            _cached_error = err_result
            _last_error_time = now
        return dict(err_result)
    except Exception as e:
        logger.warning(f"Error checking GitHub for updates: {e}")
        err_result = {
            "update_available": False,
            "current_version": current_version,
            "latest_version": current_version,
            "release_name": "",
            "release_notes": "",
            "published_at": "",
            "html_url": "",
            "is_git_repo": is_git_repo(),
            "is_frozen": is_frozen(),
            "is_installed_app": is_installed_app(),
            "has_exe_asset": False,
            "has_installer_asset": False,
            "repository": repo,
            "checked_at": now,
            "error": str(e)
        }
        with _update_lock:
            _cached_error = err_result
            _last_error_time = now
        return dict(err_result)


def get_update_status() -> Dict[str, Any]:
    """Returns a snapshot of the current update execution state."""
    with _update_lock:
        return dict(_update_state)


def _log_state(step: str, message: str, progress: int, log_line: Optional[str] = None):
    """Internal helper to safely update the progress state."""
    with _update_lock:
        _update_state["step"] = step
        _update_state["message"] = message
        _update_state["progress"] = progress
        if log_line:
            _update_state["logs"].append(log_line)
            logger.info(f"[{progress}%] {log_line}")


def _run_subprocess(cmd: list, cwd: str, step_name: str, base_progress: int) -> str:
    """Executes a CLI command and records output safely."""
    _log_state(step_name, f"Executando: {' '.join(cmd)}", base_progress, f">> {' '.join(cmd)}")
    use_shell = sys.platform == "win32"
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        shell=use_shell
    )
    output_lines = []
    if proc.stdout:
        for line in iter(proc.stdout.readline, ''):
            if not line:
                break
            clean_line = line.strip()
            if clean_line:
                output_lines.append(clean_line)
                with _update_lock:
                    _update_state["logs"].append(clean_line)
        proc.stdout.close()
    proc.wait()

    if proc.returncode != 0:
        err_msg = f"Falha no comando {' '.join(cmd)} (código {proc.returncode})"
        _log_state(step_name, err_msg, base_progress, f"ERRO: {err_msg}")
        raise RuntimeError(err_msg)

    return "\n".join(output_lines)


def _validate_downloaded_executable(path: str, downloaded: int, expected_size: int) -> None:
    """Reject incomplete or structurally invalid Windows executables before handoff."""
    if not isinstance(expected_size, int) or expected_size <= 0 or downloaded != expected_size:
        raise ValueError("update_invalid_download")
    with open(path, "rb") as file:
        header = file.read(64)
        if len(header) != 64 or header[:2] != b"MZ":
            raise ValueError("update_invalid_download")
        pe_offset = struct.unpack_from("<I", header, 60)[0]
        if pe_offset < 64 or pe_offset + 24 > downloaded:
            raise ValueError("update_invalid_download")
        file.seek(pe_offset)
        pe_header = file.read(24)
        if len(pe_header) != 24 or pe_header[:4] != b"PE\0\0":
            raise ValueError("update_invalid_download")
        sections = struct.unpack_from("<H", pe_header, 6)[0]
        optional_size = struct.unpack_from("<H", pe_header, 20)[0]
        section_table = pe_offset + 24 + optional_size
        if not sections or optional_size < 96 or section_table + sections * 40 > downloaded:
            raise ValueError("update_invalid_download")
        if file.read(2) not in (b"\x0b\x01", b"\x0b\x02"):
            raise ValueError("update_invalid_download")
        file.seek(section_table)
        for _ in range(sections):
            section = file.read(40)
            raw_size, raw_offset = struct.unpack_from("<II", section, 16)
            if raw_size and (raw_offset > downloaded or raw_size > downloaded - raw_offset):
                raise ValueError("update_invalid_download")


_SAFE_HOST_RE = re.compile(r"^[A-Za-z0-9.\-:]+$")


def _clean_relaunch_env(extra_env: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    """Build a process environment free of PyInstaller onefile bootstrap variables."""
    env = os.environ.copy()
    for key in list(env.keys()):
        if key.startswith("_PYI_") or key.startswith("_MEIPASS"):
            env.pop(key, None)

    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        norm_meipass = os.path.normcase(os.path.abspath(meipass))
        for pw_env in ("PLAYWRIGHT_NODEJS_PATH", "PLAYWRIGHT_BROWSERS_PATH"):
            pw_val = env.get(pw_env)
            if pw_val and os.path.normcase(os.path.abspath(pw_val)).startswith(norm_meipass):
                env.pop(pw_env, None)
        path_val = env.get("PATH")
        if path_val:
            cleaned_parts = [
                part for part in path_val.split(os.pathsep)
                if part and not os.path.normcase(os.path.abspath(part)).startswith(norm_meipass)
            ]
            env["PATH"] = os.pathsep.join(cleaned_parts)

    if extra_env:
        env.update(extra_env)
    return env


def _collect_safe_relaunch_args(argv: list[str]) -> str:
    """Return validated CLI flags (such as --server/--port) to preserve on frozen restart."""
    if not is_frozen() or not argv:
        return ""
    tokens: list[str] = []
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg in ("--server", "--no-window", "--headed"):
            tokens.append(arg)
        elif arg == "--port" and i + 1 < len(argv):
            try:
                port = int(argv[i + 1])
                if 1 <= port <= 65535:
                    tokens.extend(["--port", str(port)])
            except ValueError:
                pass
            i += 1
        elif arg == "--host" and i + 1 < len(argv):
            host = argv[i + 1]
            if _SAFE_HOST_RE.match(host):
                tokens.extend(["--host", host])
            i += 1
        i += 1
    return " ".join(tokens)


def _download_and_validate_executable(
    download_url: str,
    dest_path: str,
    expected_size: int,
    step_name: str,
    start_message: str,
) -> None:
    """Download a Windows PE binary and validate its byte count and headers before launch."""
    _log_state(step_name, start_message, 15, f"Baixando de: {download_url}")
    req = urllib.request.Request(download_url, headers={"User-Agent": "IMAGEX-App-AutoUpdater"})
    if not isinstance(expected_size, int) or expected_size <= 0:
        raise ValueError("update_invalid_download")
    with _urlopen_https(req, timeout=30) as response, open(dest_path, "wb") as out_file:
        content_length = int(response.getheader("Content-Length", 0) or 0)
        downloaded = 0
        while True:
            buffer = response.read(65536)
            if not buffer:
                break
            downloaded += len(buffer)
            if downloaded > expected_size:
                raise ValueError("update_invalid_download")
            out_file.write(buffer)
            if content_length > 0:
                pct = min(90, 15 + int((downloaded / content_length) * 75))
                _log_state(
                    step_name,
                    f"Baixando executável ({downloaded // (1024 * 1024)}MB / {content_length // (1024 * 1024)}MB)...",
                    pct,
                )
        out_file.flush()
        os.fsync(out_file.fileno())
    if content_length > 0 and downloaded != content_length:
        raise ValueError("update_invalid_download")
    _validate_downloaded_executable(dest_path, downloaded, expected_size)


def _execute_installed_app_update(installer_url: str, expected_size: int = 0) -> None:
    """Download and run the silent Inno Setup installer to update an installed desktop build."""
    staging_dir = tempfile.mkdtemp(prefix="imagex-setup-update-")
    installer_path = os.path.join(staging_dir, "IMAGEX-Setup.exe")
    try:
        _download_and_validate_executable(
            installer_url,
            installer_path,
            expected_size,
            "installer_download",
            "Iniciando download do instalador de atualização...",
        )
    except Exception:
        shutil.rmtree(staging_dir, ignore_errors=True)
        raise

    _log_state(
        "installer_launch",
        "Aplicando atualização e reiniciando automaticamente...",
        92,
        "Executando instalador oficial do IMAGEX em modo silencioso...",
    )
    env = _clean_relaunch_env()
    subprocess.Popen(
        [
            installer_path,
            "/VERYSILENT",
            "/SUPPRESSMSGBOXES",
            "/NORESTART",
            "/CLOSEAPPLICATIONS",
            "/RESTARTAPPLICATIONS",
        ],
        cwd=staging_dir,
        env=env,
        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP | getattr(subprocess, "DETACHED_PROCESS", 0x00000008),
    )
    time.sleep(1.0)
    os._exit(0)


def _execute_frozen_exe_update(exe_url: str, expected_size: int = 0):
    """
    Download and validate a new executable into an isolated system temp folder,
    wait for the running executable to unlock after exit, replace it in place,
    clean up all staging files, and automatically relaunch the updated app.
    """
    current_exe = os.path.abspath(sys.executable)
    exe_dir = os.path.dirname(current_exe)
    staging_dir = tempfile.mkdtemp(prefix="imagex-update-")
    new_exe = os.path.join(staging_dir, "update.exe")
    backup_exe = os.path.join(staging_dir, "previous.exe")
    bat_file = os.path.join(staging_dir, "apply_update.bat")

    try:
        _download_and_validate_executable(
            exe_url,
            new_exe,
            expected_size,
            "exe_download",
            "Iniciando download do novo executável...",
        )
    except Exception:
        shutil.rmtree(staging_dir, ignore_errors=True)
        raise

    _log_state("exe_swap", "Substituindo executável e reiniciando automaticamente...", 92, "Substituindo aplicativo existente e preparando reinício automático...")

    # Windows batch script: wait until the exiting process (and PyInstaller bootloader) releases
    # the target .exe lock, swap atomically with rollback protection, relaunch, and remove staging.
    bat_content = """@echo off
setlocal DisableDelayedExpansion
chcp 65001 > nul
if not defined IMAGEX_UPDATE_LOCK_RETRIES set "IMAGEX_UPDATE_LOCK_RETRIES=45"
ping -n 2 127.0.0.1 > nul
set /a _tries=0
:wait_unlock
if not exist "%IMAGEX_UPDATE_CURRENT%" goto unlocked
2>nul (type nul >> "%IMAGEX_UPDATE_CURRENT%") && goto unlocked
set /a _tries+=1
if %_tries% geq %IMAGEX_UPDATE_LOCK_RETRIES% goto lock_timeout
ping -n 2 127.0.0.1 > nul
goto wait_unlock
:unlocked
copy /b /y "%IMAGEX_UPDATE_CURRENT%" "%IMAGEX_UPDATE_BACKUP%" > nul 2>&1
if errorlevel 1 goto backup_failed
if not exist "%IMAGEX_UPDATE_NEW%" goto restore
copy /b /y "%IMAGEX_UPDATE_NEW%" "%IMAGEX_UPDATE_CURRENT%" > nul 2>&1
if errorlevel 1 goto restore
fc /b "%IMAGEX_UPDATE_NEW%" "%IMAGEX_UPDATE_CURRENT%" > nul 2>&1
if errorlevel 1 goto restore
goto relaunch
:restore
set /a _rtries=0
:restore_retry
if not exist "%IMAGEX_UPDATE_BACKUP%" goto relaunch
copy /b /y "%IMAGEX_UPDATE_BACKUP%" "%IMAGEX_UPDATE_CURRENT%" > nul 2>&1
if not errorlevel 1 goto restore_verify
set /a _rtries+=1
if %_rtries% geq 5 exit /b 1
ping -n 2 127.0.0.1 > nul
goto restore_retry
:restore_verify
fc /b "%IMAGEX_UPDATE_BACKUP%" "%IMAGEX_UPDATE_CURRENT%" > nul 2>&1
if errorlevel 1 exit /b 1
:backup_failed
:lock_timeout
:relaunch
start "" /D "%IMAGEX_UPDATE_DIR%" "%IMAGEX_UPDATE_CURRENT%" %IMAGEX_UPDATE_ARGS%
(goto) 2>nul & endlocal & rmdir /s /q "%IMAGEX_UPDATE_STAGING%" > nul 2>&1 & exit /b 0
"""
    with open(bat_file, "w", encoding="utf-8") as f:
        f.write(bat_content)

    # Launch batch script in detached process with a clean environment and exit
    extra_env = {
        "IMAGEX_UPDATE_CURRENT": current_exe,
        "IMAGEX_UPDATE_NEW": new_exe,
        "IMAGEX_UPDATE_BACKUP": backup_exe,
        "IMAGEX_UPDATE_STAGING": staging_dir,
        "IMAGEX_UPDATE_DIR": exe_dir,
    }
    relaunch_args = _collect_safe_relaunch_args(sys.argv[1:])
    if relaunch_args:
        extra_env["IMAGEX_UPDATE_ARGS"] = relaunch_args
    env = _clean_relaunch_env(extra_env)
    subprocess.Popen(
        ["cmd.exe", "/d", "/c", bat_file],
        cwd=exe_dir,
        env=env,
        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP | getattr(subprocess, "DETACHED_PROCESS", 0x00000008)
    )
    time.sleep(1.0)
    os._exit(0)


def _execute_update_sequence():
    """Background worker that applies the update autonomously."""
    global _update_state
    try:
        with _update_lock:
            _update_state["status"] = "in_progress"
            _update_state["progress"] = 5
            _update_state["step"] = "init"
            _update_state["message"] = "Iniciando processo autônomo de atualização..."
            _update_state["error"] = None
            _update_state["logs"] = ["Iniciando verificação do ambiente local..."]

        # Case A: Executable Mode (sys.frozen)
        if is_frozen():
            check_data = _cached_check or {}
            if is_installed_app() and check_data.get("installer_asset_url"):
                _execute_installed_app_update(
                    check_data["installer_asset_url"],
                    check_data.get("installer_asset_size") or 0,
                )
                return
            exe_url = check_data.get("exe_asset_url")
            if not exe_url:
                raise RuntimeError(
                    "Esta versão não possui um executável (.exe) anexado no GitHub Releases. "
                    "Acesse o link do GitHub para baixar o release ou atualizar pelo código-fonte."
                )
            _execute_frozen_exe_update(exe_url, check_data.get("exe_asset_size") or 0)
            return

        # Case B: Source / Git Repository Mode
        if not is_git_repo():
            raise RuntimeError(
                "O diretório atual não é um repositório git clonado. "
                "Para atualizar automaticamente, o app requer execução via repositório git ou executável oficial."
            )

        # 1. Fetch
        _log_state("git_fetch", "Buscando novas atualizações no GitHub...", 20, "Conectando ao GitHub (git fetch)...")
        _run_subprocess(["git", "fetch", "origin", "main"], ROOT_DIR, "git_fetch", 25)

        # 2. Pull
        _log_state("git_pull", "Mesclando as novidades do app (git pull)...", 45, "Atualizando código-fonte local...")
        _run_subprocess(["git", "pull", "origin", "main"], ROOT_DIR, "git_pull", 50)

        # 3. Dependencies check
        req_file = os.path.join(ROOT_DIR, "requirements.txt")
        if os.path.exists(req_file):
            _log_state("pip_check", "Verificando dependências Python...", 65, "Validando pacotes do backend...")
            try:
                _run_subprocess(
                    [sys.executable, "-m", "pip", "install", "-r", "requirements.txt", "--quiet"],
                    ROOT_DIR,
                    "pip_check",
                    70
                )
            except Exception as e:
                _log_state("pip_check", "Dependências Python verificadas com aviso.", 72, f"Aviso pip: {e}")

        # 4. Frontend Build
        if os.path.exists(FRONTEND_DIR):
            _log_state("npm_build", "Compilando nova interface com Vite...", 80, "Gerando bundle otimizado de produção...")
            npm_cmd = "npm.cmd" if sys.platform == "win32" else "npm"
            _run_subprocess([npm_cmd, "run", "build"], FRONTEND_DIR, "npm_build", 90)

        # 5. Success
        with _update_lock:
            _update_state["status"] = "completed"
            _update_state["progress"] = 100
            _update_state["step"] = "completed"
            _update_state["message"] = "Atualização concluída com sucesso! Pronto para reiniciar."
            _update_state["logs"].append("✓ Todas as etapas foram concluídas com êxito!")

        logger.info("Autonomous update finished successfully.")

    except Exception as e:
        logger.error(f"Autonomous update encountered an error: {e}", exc_info=True)
        with _update_lock:
            _update_state["status"] = "error"
            _update_state["error"] = str(e)
            _update_state["message"] = f"Erro durante a atualização: {e}"
            _update_state["logs"].append(f"FALHA: {e}")


def apply_update_async() -> Dict[str, Any]:
    """Starts the autonomous update process in a detached background thread."""
    with _update_lock:
        if _update_state["status"] == "in_progress":
            return {"status": "in_progress", "message": "Uma atualização já está em andamento."}

        _update_state["status"] = "in_progress"
        _update_state["progress"] = 0
        _update_state["step"] = "starting"
        _update_state["message"] = "Preparando atualização..."
        _update_state["error"] = None
        _update_state["logs"] = []

    worker = threading.Thread(target=_execute_update_sequence, name="AppAutoUpdaterWorker", daemon=True)
    worker.start()
    return {"status": "started", "message": "Atualização iniciada em segundo plano."}


def restart_server(delay_seconds: float = 2.0, port: int = 8100):
    """
    Spawns a new server process and cleanly terminates the current one
    after a short delay to allow client responses to flush.
    """
    def _delayed_restart():
        time.sleep(delay_seconds)
        logger.info("Restarting server process...")
        try:
            if is_frozen():
                cmd = [sys.executable, "--server", "--port", str(port)]
            else:
                cmd = [sys.executable, "-m", "src.main", "--server", "--port", str(port)]

            if sys.platform == "win32":
                subprocess.Popen(
                    cmd,
                    cwd=ROOT_DIR if not is_frozen() else os.path.dirname(sys.executable),
                    env=_clean_relaunch_env() if is_frozen() else None,
                    creationflags=subprocess.CREATE_NEW_PROCESS_GROUP | getattr(subprocess, "DETACHED_PROCESS", 0x00000008)
                )
            else:
                subprocess.Popen(cmd, cwd=ROOT_DIR, start_new_session=True)
        except Exception as e:
            logger.error(f"Failed to spawn new server process: {e}")
        finally:
            os._exit(0)

    t = threading.Thread(target=_delayed_restart, daemon=True)
    t.start()
    return {"status": "restarting", "message": f"Servidor reiniciando em {delay_seconds} segundos."}
