"""In-app Codec Center catalog, verified installer, anti-zip-slip extraction & rollback.

Implements Section 44.3 of Master Plan v12.0:
- Canonical catalog of Codec Center components (``ffmpeg_full``, Windows HEVC/AV1/HEIF
  extensions, GPU driver assistants AMF/NVENC/QSV, bundled ``image_heif_pack``).
- Strict HTTPS allowlist validation (``CODEC_DOWNLOAD_ALLOWED_HOSTS``).
- Strict ``safe_extract_zip()`` with anti-zip-slip, anti-symlink, and anti-zip-bomb checks.
- Mandatory SHA-256 verification via ``hmac.compare_digest()``.
- Atomic ``data/studio/runtime/active_ffmpeg.json`` switch using ``atomic_replace_win32()``
  and clean rollback to ``bundled_essentials``.
- Persistent component state in ``studio_codec_components`` (explicit column lists only).
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import hmac
import json
import logging
import os
from pathlib import Path
import re
import shutil
import stat
from typing import Any, Callable
import posixpath
import urllib.error
import urllib.request
from urllib.parse import unquote, urlparse
import zipfile

from src.server.studio.codec_probe import (
    get_active_ffmpeg_config_path,
    resolve_ffmpeg_binaries,
)
from src.server.studio.fs_utils import (
    atomic_replace_win32,
    get_studio_root,
    get_studio_temp_dir,
    safe_resolve_under,
    safe_unlink_or_tombstone,
)
from src.server.studio.studio_db import (
    get_studio_db_path,
    init_studio_db,
    open_studio_connection,
)

logger = logging.getLogger(__name__)

_SHA256_RE = re.compile(r"^[a-f0-9]{64}$")

CODEC_DOWNLOAD_ALLOWED_HOSTS: frozenset[str] = frozenset(
    {
        "github.com",
        "release-assets.githubusercontent.com",
        "objects.githubusercontent.com",
    }
)

GITHUB_ALLOWED_PATH_PREFIX = "/GyanD/codexffmpeg/releases/download/"

MAX_EXTRACT_BYTES = 400 * 1024 * 1024  # 400 MB
MAX_COMPRESSION_RATIO = 20.0
MIN_FREE_DISK_GUARD_BYTES = 256 * 1024 * 1024  # 256 MB


class CodecInstallError(ValueError):
    """Structured error raised by Codec Center validation, extraction, or installation."""

    def __init__(self, error_code: str, message: str, *, status_code: int = 422) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.message = message
        self.status_code = status_code


@dataclass(frozen=True)
class CodecComponentSpec:
    component_id: str
    kind: str  # 'in_app_download' | 'bundled_status' | 'os_store_optional' | 'driver_assistant'
    name: str
    version: str
    description: str
    download_url: str | None
    official_url: str | None
    sha256: str
    download_size_bytes: int
    disk_required_bytes: int
    can_rollback: bool
    unlocks: tuple[str, ...]


CODEC_CATALOG: dict[str, CodecComponentSpec] = {
    "ffmpeg_full": CodecComponentSpec(
        component_id="ffmpeg_full",
        kind="in_app_download",
        name="FFmpeg Completo (GyanD codexffmpeg 9.0.2)",
        version="9.0.2",
        description=(
            "Instala build completo do FFmpeg em data/studio/runtime/ffmpeg-full/ "
            "desbloqueando librubberband e filtros/decoders extras."
        ),
        download_url=(
            "https://github.com/GyanD/codexffmpeg/releases/download/9.0.2/"
            "ffmpeg-9.0.2-full_build.zip"
        ),
        official_url="https://github.com/GyanD/codexffmpeg/releases/tag/9.0.2",
        sha256="60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba",
        download_size_bytes=152_043_520,
        disk_required_bytes=456_130_560,
        can_rollback=True,
        unlocks=("librubberband", "libplacebo", "extra_decoders"),
    ),
    "image_heif_pack": CodecComponentSpec(
        component_id="image_heif_pack",
        kind="bundled_status",
        name="Suporte Nativo HEIC/HEIF & AVIF (pillow-heif)",
        version="0.18.0",
        description="Decodificação rápida de fotos iPhone HEIC/HEIF e imagens AVIF com preservação de ICC e Alpha.",
        download_url=None,
        official_url=None,
        sha256="0" * 64,
        download_size_bytes=0,
        disk_required_bytes=0,
        can_rollback=False,
        unlocks=("heic", "heif", "avif"),
    ),
    "win_hevc_extension": CodecComponentSpec(
        component_id="win_hevc_extension",
        kind="os_store_optional",
        name="Extensões de Vídeo HEVC (Windows)",
        version="os-store",
        description="Permite preview nativo de vídeos HEVC (iPhone) no WebView2 do Windows 11 sem proxy obrigatório.",
        download_url=None,
        official_url="https://apps.microsoft.com/detail/9nmzlz57r3t7",
        sha256="0" * 64,
        download_size_bytes=0,
        disk_required_bytes=0,
        can_rollback=False,
        unlocks=("hevc_native_preview",),
    ),
    "win_av1_extension": CodecComponentSpec(
        component_id="win_av1_extension",
        kind="os_store_optional",
        name="Extensão de Vídeo AV1 (Windows)",
        version="os-store",
        description="Permite preview nativo de vídeos AV1 (YouTube 4K/8K) no Windows 11.",
        download_url=None,
        official_url="https://apps.microsoft.com/detail/9mvzqvxjbq9v",
        sha256="0" * 64,
        download_size_bytes=0,
        disk_required_bytes=0,
        can_rollback=False,
        unlocks=("av1_native_preview",),
    ),
    "win_heif_extension": CodecComponentSpec(
        component_id="win_heif_extension",
        kind="os_store_optional",
        name="Extensões de Imagem HEIF (Windows)",
        version="os-store",
        description="Habilita miniaturas e decodificação HEIF/HEIC no Explorador de Arquivos do Windows.",
        download_url=None,
        official_url="https://apps.microsoft.com/detail/9pmmsr1cgpwg",
        sha256="0" * 64,
        download_size_bytes=0,
        disk_required_bytes=0,
        can_rollback=False,
        unlocks=("heif_os_preview",),
    ),
    "hw_accel_amd_amf": CodecComponentSpec(
        component_id="hw_accel_amd_amf",
        kind="driver_assistant",
        name="Aceleração GPU AMD Radeon (AMF)",
        version="driver",
        description="Drivers oficiais AMD Adrenalin para habilitar h264_amf e hevc_amf.",
        download_url=None,
        official_url="https://www.amd.com/en/support",
        sha256="0" * 64,
        download_size_bytes=0,
        disk_required_bytes=0,
        can_rollback=False,
        unlocks=("h264_amf", "hevc_amf"),
    ),
    "hw_accel_nvidia_nvenc": CodecComponentSpec(
        component_id="hw_accel_nvidia_nvenc",
        kind="driver_assistant",
        name="Aceleração GPU NVIDIA GeForce/RTX (NVENC)",
        version="driver",
        description="Drivers oficiais NVIDIA para habilitar h264_nvenc e hevc_nvenc.",
        download_url=None,
        official_url="https://www.nvidia.com/Download/index.aspx",
        sha256="0" * 64,
        download_size_bytes=0,
        disk_required_bytes=0,
        can_rollback=False,
        unlocks=("h264_nvenc", "hevc_nvenc"),
    ),
    "hw_accel_intel_qsv": CodecComponentSpec(
        component_id="hw_accel_intel_qsv",
        kind="driver_assistant",
        name="Aceleração GPU Intel Quick Sync (QSV)",
        version="driver",
        description="Drivers oficiais Intel Graphics para habilitar h264_qsv e hevc_qsv.",
        download_url=None,
        official_url="https://www.intel.com/content/www/us/en/download-center/home.html",
        sha256="0" * 64,
        download_size_bytes=0,
        disk_required_bytes=0,
        can_rollback=False,
        unlocks=("h264_qsv", "hevc_qsv"),
    ),
}


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def validate_download_url(url: str) -> str:
    """Validate that a binary download URL uses HTTPS and an allowlisted host/prefix."""
    parsed = urlparse((url or "").strip())
    if parsed.scheme.lower() != "https":
        raise CodecInstallError(
            "CODEC_HOST_NOT_ALLOWED",
            f"Only HTTPS codec downloads are permitted (got scheme {parsed.scheme!r}).",
            status_code=403,
        )
    host = (parsed.hostname or "").lower()
    if host not in CODEC_DOWNLOAD_ALLOWED_HOSTS:
        raise CodecInstallError(
            "CODEC_HOST_NOT_ALLOWED",
            f"Download host {host!r} is not in CODEC_DOWNLOAD_ALLOWED_HOSTS.",
            status_code=403,
        )
    raw_path = parsed.path or ""
    decoded_path = unquote(raw_path)
    if ".." in raw_path or ".." in decoded_path or "\\" in raw_path or "\\" in decoded_path or "\x00" in decoded_path:
        raise CodecInstallError(
            "CODEC_HOST_NOT_ALLOWED",
            f"Path traversal sequence rejected in download URL: {parsed.path!r}.",
            status_code=403,
        )
    norm_path = posixpath.normpath(decoded_path)
    if host == "github.com" and not norm_path.startswith(GITHUB_ALLOWED_PATH_PREFIX):
        raise CodecInstallError(
            "CODEC_HOST_NOT_ALLOWED",
            f"GitHub path {parsed.path!r} must start with {GITHUB_ALLOWED_PATH_PREFIX!r}.",
            status_code=403,
        )
    return url.strip()


def compute_file_sha256(file_path: str | os.PathLike[str]) -> str:
    """Compute lowercase hexadecimal SHA-256 digest of ``file_path``."""
    target = Path(file_path)
    digest = hashlib.sha256()
    with target.open("rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest().lower()


def verify_file_sha256(file_path: str | os.PathLike[str], expected_sha256: str) -> str:
    """Verify ``file_path`` against a pinned 64-char hex SHA-256 digest."""
    expected = (expected_sha256 or "").strip().lower()
    if not _SHA256_RE.match(expected):
        raise CodecInstallError(
            "CODEC_INVALID_SHA256",
            "Expected SHA-256 must be a valid 64-character lowercase hex string.",
            status_code=422,
        )
    actual = compute_file_sha256(file_path)
    if not hmac.compare_digest(actual, expected):
        raise CodecInstallError(
            "CODEC_CHECKSUM_MISMATCH",
            f"SHA-256 mismatch for {Path(file_path).name}: expected {expected[:12]}..., got {actual[:12]}...",
            status_code=422,
        )
    return actual


def _is_zip_symlink(info: zipfile.ZipInfo) -> bool:
    mode = (info.external_attr >> 16) & 0o170000
    return stat.S_ISLNK(mode)


def _validate_zip_member_name(member_name: str) -> str:
    if not member_name or "\x00" in member_name:
        raise CodecInstallError(
            "CODEC_ZIP_SLIP_BLOCKED",
            f"Invalid archive member name: {member_name!r}",
            status_code=422,
        )
    normalized = member_name.replace("\\", "/")
    if normalized.startswith("/") or (len(normalized) >= 2 and normalized[1] == ":"):
        raise CodecInstallError(
            "CODEC_ZIP_SLIP_BLOCKED",
            f"Absolute path blocked in archive member: {member_name!r}",
            status_code=422,
        )
    parts = [part for part in normalized.split("/") if part]
    if any(part == ".." for part in parts):
        raise CodecInstallError(
            "CODEC_ZIP_SLIP_BLOCKED",
            f"Path traversal ('..') blocked in archive member: {member_name!r}",
            status_code=422,
        )
    return normalized


def safe_extract_zip(
    zip_path: str | os.PathLike[str],
    dest_dir: str | os.PathLike[str],
    *,
    allowed_members: set[str] | None = None,
    max_total_bytes: int = MAX_EXTRACT_BYTES,
    max_compression_ratio: float = MAX_COMPRESSION_RATIO,
) -> list[Path]:
    """Safely extract a ZIP archive with strict anti-zip-slip, anti-symlink, and anti-zip-bomb checks."""
    archive = Path(zip_path)
    dest_root = Path(dest_dir).resolve()
    dest_root.mkdir(parents=True, exist_ok=True)

    extracted: list[Path] = []
    total_written = 0

    with zipfile.ZipFile(archive, "r") as zf:
        infos = zf.infolist()

        # Pass 1: Validate every member before writing a single byte to disk
        for info in infos:
            norm_name = _validate_zip_member_name(info.filename)
            if _is_zip_symlink(info):
                raise CodecInstallError(
                    "CODEC_ZIP_SLIP_BLOCKED",
                    f"Symlink entry blocked in archive: {info.filename!r}",
                    status_code=422,
                )
            if info.is_dir():
                continue
            if allowed_members is not None and norm_name not in allowed_members:
                continue

            if info.file_size > max_total_bytes:
                raise CodecInstallError(
                    "CODEC_ZIP_SLIP_BLOCKED",
                    f"Archive member exceeds maximum allowed size: {info.filename!r}",
                    status_code=422,
                )
            if info.compress_size > 0 and (info.file_size / info.compress_size) > max_compression_ratio:
                raise CodecInstallError(
                    "CODEC_ZIP_SLIP_BLOCKED",
                    f"Suspicious compression ratio blocked in archive: {info.filename!r}",
                    status_code=422,
                )

            # Verify resolved destination stays strictly under dest_root
            try:
                safe_resolve_under(dest_root, norm_name)
            except ValueError as exc:
                raise CodecInstallError(
                    "CODEC_ZIP_SLIP_BLOCKED",
                    f"Zip-slip target blocked for {info.filename!r}: {exc}",
                    status_code=422,
                ) from exc

        # Pass 2: Stream-extract validated members
        for info in infos:
            if info.is_dir():
                continue
            norm_name = _validate_zip_member_name(info.filename)
            if allowed_members is not None and norm_name not in allowed_members:
                continue

            target_path = safe_resolve_under(dest_root, norm_name)
            # Ensure no existing parent directory is a symlink escaping dest_root
            for parent in target_path.parents:
                if parent == dest_root:
                    break
                if parent.is_symlink():
                    raise CodecInstallError(
                        "CODEC_ZIP_SLIP_BLOCKED",
                        f"Symlink parent directory blocked: {parent}",
                        status_code=422,
                    )

            target_path.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(info, "r") as src_stream, target_path.open("wb") as dst_stream:
                while True:
                    chunk = src_stream.read(256 * 1024)
                    if not chunk:
                        break
                    total_written += len(chunk)
                    if total_written > max_total_bytes:
                        raise CodecInstallError(
                            "CODEC_ZIP_SLIP_BLOCKED",
                            "Archive exceeded maximum allowed uncompressed size.",
                            status_code=422,
                        )
                    dst_stream.write(chunk)
            extracted.append(target_path)

    return extracted


def write_active_ffmpeg_config(
    config: dict[str, Any],
    *,
    base_dir: str | os.PathLike[str] | None = None,
) -> Path:
    """Atomically write ``data/studio/runtime/active_ffmpeg.json`` using ``atomic_replace_win32``."""
    cfg_path = get_active_ffmpeg_config_path(base_dir)
    cfg_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = cfg_path.with_name(f".{cfg_path.name}.tmp")
    tmp_path.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return atomic_replace_win32(tmp_path, cfg_path)


def _upsert_component_state(
    db_file: Path,
    *,
    component_id: str,
    version: str,
    status: str,
    install_dir: str | None,
    archive_sha256: str,
    size_bytes: int,
    last_error: str | None,
    installed_at: str | None,
) -> None:
    now = _utc_now_iso()
    conn = open_studio_connection(db_file)
    try:
        conn.execute(
            """
            INSERT INTO studio_codec_components (
                component_id,
                version,
                status,
                install_dir,
                archive_sha256,
                size_bytes,
                last_error,
                installed_at,
                updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(component_id) DO UPDATE SET
                version = excluded.version,
                status = excluded.status,
                install_dir = excluded.install_dir,
                archive_sha256 = excluded.archive_sha256,
                size_bytes = excluded.size_bytes,
                last_error = excluded.last_error,
                installed_at = COALESCE(excluded.installed_at, studio_codec_components.installed_at),
                updated_at = excluded.updated_at;
            """,
            (
                component_id,
                version,
                status,
                install_dir,
                archive_sha256,
                int(size_bytes),
                last_error,
                installed_at,
                now,
            ),
        )
        conn.commit()
    finally:
        conn.close()


def _list_db_component_states(db_file: Path) -> dict[str, dict[str, Any]]:
    conn = open_studio_connection(db_file)
    try:
        rows = conn.execute(
            """
            SELECT
                component_id,
                version,
                status,
                install_dir,
                archive_sha256,
                size_bytes,
                last_error,
                installed_at,
                updated_at
            FROM studio_codec_components;
            """
        ).fetchall()
        return {
            str(row["component_id"]): {
                "componentId": row["component_id"],
                "version": row["version"],
                "status": row["status"],
                "installDir": row["install_dir"],
                "archiveSha256": row["archive_sha256"],
                "sizeBytes": int(row["size_bytes"]),
                "lastError": row["last_error"],
                "installedAt": row["installed_at"],
                "updatedAt": row["updated_at"],
            }
            for row in rows
        }
    finally:
        conn.close()


def get_codec_catalog(
    *,
    db_path: str | os.PathLike[str] | None = None,
    base_dir: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    """Return the Codec Center catalog merged with persisted DB state and active runtime."""
    db_file = Path(db_path) if db_path is not None else get_studio_db_path(base_dir)
    init_studio_db(db_file)

    db_states = _list_db_component_states(db_file)
    resolved = resolve_ffmpeg_binaries(base_dir=base_dir)

    heif_installed = False
    try:
        import pillow_heif  # type: ignore[import-not-found]  # noqa: F401

        heif_installed = True
    except Exception:
        heif_installed = False

    items: list[dict[str, Any]] = []
    for comp_id, spec in CODEC_CATALOG.items():
        saved = db_states.get(comp_id)
        if saved is not None:
            status = saved["status"]
        elif comp_id == "image_heif_pack":
            status = "installed" if heif_installed else "not_installed"
        else:
            status = "not_installed"

        items.append(
            {
                "componentId": spec.component_id,
                "kind": spec.kind,
                "type": spec.kind,
                "name": spec.name,
                "version": spec.version,
                "description": spec.description,
                "status": status,
                "downloadUrl": spec.download_url,
                "officialUrl": spec.official_url,
                "sha256": spec.sha256 if spec.kind == "in_app_download" else None,
                "downloadSizeBytes": spec.download_size_bytes,
                "diskRequiredBytes": spec.disk_required_bytes,
                "canRollback": spec.can_rollback,
                "unlocks": list(spec.unlocks),
                "installDir": saved["installDir"] if saved else None,
                "lastError": saved["lastError"] if saved else None,
                "installedAt": saved["installedAt"] if saved else None,
                "updatedAt": saved["updatedAt"] if saved else None,
            }
        )

    return {
        "activeProfile": resolved.profile,
        "activeSource": resolved.source,
        "components": items,
    }


def _find_extracted_binary(root_dir: Path, stem: str) -> Path | None:
    for candidate_name in (f"{stem}.exe", stem):
        for match in sorted(root_dir.rglob(candidate_name)):
            if match.is_file():
                return match
    return None


def install_codec_component(
    component_id: str,
    *,
    archive_path: str | os.PathLike[str] | None = None,
    expected_sha256: str | None = None,
    download_url: str | None = None,
    db_path: str | os.PathLike[str] | None = None,
    base_dir: str | os.PathLike[str] | None = None,
    verify_binary_fn: Callable[[Path], bool] | None = None,
) -> dict[str, Any]:
    """Install a verified Codec Center component with SHA-256, anti-zip-slip, and atomic activation.

    If verification fails after extraction, performs a clean rollback to ``bundled_essentials``.
    """
    spec = CODEC_CATALOG.get(component_id)
    if spec is None:
        raise CodecInstallError(
            "CODEC_UNKNOWN_COMPONENT",
            f"Unknown codec component: {component_id!r}",
            status_code=400,
        )
    if spec.kind != "in_app_download":
        raise CodecInstallError(
            "CODEC_NOT_INSTALLABLE_IN_APP",
            f"Component {component_id!r} ({spec.kind}) cannot be installed in-app.",
            status_code=400,
        )

    if download_url is not None:
        validate_download_url(download_url)

    db_file = Path(db_path) if db_path is not None else get_studio_db_path(base_dir)
    init_studio_db(db_file)

    pinned_sha = (expected_sha256 or spec.sha256).strip().lower()
    studio_root = get_studio_root(base_dir)
    studio_root.mkdir(parents=True, exist_ok=True)

    downloaded_tmp_archive: Path | None = None
    if archive_path is None:
        target_url = validate_download_url(download_url or spec.download_url or "")
        tmp_dir = studio_root / "tmp"
        tmp_dir.mkdir(parents=True, exist_ok=True)
        downloaded_tmp_archive = tmp_dir / f"{spec.component_id}_{spec.version}.zip"
        req = urllib.request.Request(
            target_url,
            headers={"User-Agent": "IMAGEX-Studio/1.0"},
        )
        try:
            with urllib.request.urlopen(req, timeout=60) as resp, downloaded_tmp_archive.open("wb") as out_fh:
                while True:
                    buf = resp.read(1024 * 1024)
                    if not buf:
                        break
                    out_fh.write(buf)
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            downloaded_tmp_archive.unlink(missing_ok=True)
            raise CodecInstallError(
                "CODEC_DOWNLOAD_FAILED",
                f"Failed to download codec archive from {target_url}: {exc}",
                status_code=502,
            ) from exc
        archive_file = downloaded_tmp_archive
    else:
        archive_file = Path(archive_path)
    if not archive_file.is_file():
        raise CodecInstallError(
            "CODEC_ARCHIVE_NOT_FOUND",
            f"Archive file not found: {archive_file}",
            status_code=404,
        )

    archive_size = archive_file.stat().st_size
    try:
        free_bytes = shutil.disk_usage(studio_root).free
        required_bytes = max(archive_size * 3, 1024)
        if free_bytes < required_bytes:
            raise CodecInstallError(
                "INSUFFICIENT_STORAGE",
                f"Insufficient disk space: need {required_bytes} bytes, have {free_bytes}.",
                status_code=507,
            )
    except OSError:
        pass

    _upsert_component_state(
        db_file,
        component_id=spec.component_id,
        version=spec.version,
        status="installing",
        install_dir=None,
        archive_sha256=pinned_sha,
        size_bytes=archive_size,
        last_error=None,
        installed_at=None,
    )

    staging_dir = get_studio_temp_dir(base_dir=base_dir, job_id=f"codec_{spec.component_id}")
    if staging_dir.exists():
        shutil.rmtree(staging_dir, ignore_errors=True)
    staging_dir.mkdir(parents=True, exist_ok=True)

    try:
        # 1. Mandatory SHA-256 verification
        verified_sha = verify_file_sha256(archive_file, pinned_sha)

        # 2. Safe anti-zip-slip extraction
        extracted_files = safe_extract_zip(archive_file, staging_dir)
        ffmpeg_extracted = _find_extracted_binary(staging_dir, "ffmpeg")
        ffprobe_extracted = _find_extracted_binary(staging_dir, "ffprobe")

        if ffmpeg_extracted is None:
            raise CodecInstallError(
                "CODEC_BINARY_MISSING",
                "Archive did not contain an ffmpeg binary.",
                status_code=422,
            )

        # 3. Promote to immutable version directory
        target_dir = studio_root / "runtime" / "ffmpeg-full" / f"v{spec.version}"
        target_dir.mkdir(parents=True, exist_ok=True)

        final_ffmpeg = target_dir / ffmpeg_extracted.name
        atomic_replace_win32(ffmpeg_extracted, final_ffmpeg)
        try:
            final_ffmpeg.chmod(final_ffmpeg.stat().st_mode | stat.S_IXUSR)
        except OSError:
            pass

        final_ffprobe: Path | None = None
        if ffprobe_extracted is not None:
            final_ffprobe = target_dir / ffprobe_extracted.name
            atomic_replace_win32(ffprobe_extracted, final_ffprobe)
            try:
                final_ffprobe.chmod(final_ffprobe.stat().st_mode | stat.S_IXUSR)
            except OSError:
                pass

        # 4. Post-install verification (rolls back cleanly to bundled if it fails)
        if verify_binary_fn is not None and not verify_binary_fn(final_ffmpeg):
            rollback_codec_runtime(
                component_id=spec.component_id,
                db_path=db_file,
                base_dir=base_dir,
                remove_files=False,
            )
            raise CodecInstallError(
                "CODEC_POST_INSTALL_PROBE_FAILED",
                f"Post-install verification failed for {final_ffmpeg.name}; rolled back to bundled.",
                status_code=422,
            )

        # 5. Atomic switch of active_ffmpeg.json
        now = _utc_now_iso()
        active_cfg = {
            "profile": "ffmpeg_full",
            "version": spec.version,
            "binDir": str(target_dir.resolve()),
            "ffmpegPath": str(final_ffmpeg.resolve()),
            "ffprobePath": str(final_ffprobe.resolve()) if final_ffprobe else None,
            "archiveSha256": verified_sha,
            "activatedAt": now,
        }
        cfg_path = write_active_ffmpeg_config(active_cfg, base_dir=base_dir)

        _upsert_component_state(
            db_file,
            component_id=spec.component_id,
            version=spec.version,
            status="active",
            install_dir=str(target_dir.resolve()),
            archive_sha256=verified_sha,
            size_bytes=archive_size,
            last_error=None,
            installed_at=now,
        )

        return {
            "status": "active",
            "componentId": spec.component_id,
            "version": spec.version,
            "archiveSha256": verified_sha,
            "installDir": str(target_dir.resolve()),
            "activeConfigPath": str(cfg_path),
            "extractedCount": len(extracted_files),
            "activeProfile": "ffmpeg_full",
        }
    except CodecInstallError as exc:
        _upsert_component_state(
            db_file,
            component_id=spec.component_id,
            version=spec.version,
            status="failed",
            install_dir=None,
            archive_sha256=pinned_sha,
            size_bytes=archive_size,
            last_error=f"{exc.error_code}: {exc.message}",
            installed_at=None,
        )
        raise
    except Exception as exc:
        _upsert_component_state(
            db_file,
            component_id=spec.component_id,
            version=spec.version,
            status="failed",
            install_dir=None,
            archive_sha256=pinned_sha,
            size_bytes=archive_size,
            last_error=str(exc),
            installed_at=None,
        )
        raise
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)


def rollback_codec_runtime(
    component_id: str = "ffmpeg_full",
    *,
    db_path: str | os.PathLike[str] | None = None,
    base_dir: str | os.PathLike[str] | None = None,
    remove_files: bool = False,
) -> dict[str, Any]:
    """Atomically roll back ``active_ffmpeg.json`` to ``bundled_essentials``."""
    db_file = Path(db_path) if db_path is not None else get_studio_db_path(base_dir)
    init_studio_db(db_file)

    now = _utc_now_iso()
    rollback_cfg = {
        "profile": "bundled_essentials",
        "version": "bundled",
        "binDir": None,
        "ffmpegPath": None,
        "ffprobePath": None,
        "rolledBackAt": now,
    }
    cfg_path = write_active_ffmpeg_config(rollback_cfg, base_dir=base_dir)

    db_states = _list_db_component_states(db_file)
    existing = db_states.get(component_id)
    deferred_cleanup = False

    if existing is not None:
        install_dir_str = existing.get("installDir")
        new_status = "installed"
        if remove_files and install_dir_str:
            install_dir = Path(install_dir_str)
            if install_dir.exists():
                all_deleted = True
                for item in sorted(install_dir.rglob("*"), reverse=True):
                    if item.is_file():
                        if not safe_unlink_or_tombstone(item):
                            all_deleted = False
                            deferred_cleanup = True
                if all_deleted:
                    shutil.rmtree(install_dir, ignore_errors=True)
                    new_status = "not_installed"
                    install_dir_str = None
                else:
                    new_status = "pending_removal"
            else:
                new_status = "not_installed"
                install_dir_str = None

        _upsert_component_state(
            db_file,
            component_id=component_id,
            version=str(existing.get("version") or "9.0.2"),
            status=new_status,
            install_dir=install_dir_str,
            archive_sha256=str(existing.get("archiveSha256") or ("0" * 64)),
            size_bytes=int(existing.get("sizeBytes") or 0),
            last_error=None,
            installed_at=existing.get("installedAt"),
        )

    return {
        "status": "rolled_back",
        "componentId": component_id,
        "activeProfile": "bundled_essentials",
        "activeJobsUnaffected": True,
        "activeConfigPath": str(cfg_path),
        "deferredCleanup": deferred_cleanup,
        "rolledBackAt": now,
    }
