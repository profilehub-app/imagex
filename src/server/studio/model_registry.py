"""Canonical ONNX/AI Model Registry and strict SHA-256 integrity verifier for IMAGEX Studio.

Addresses GAP-A13, FOR-14, FOR-15, IND-11 and test gate T-42:
- Single source of truth loaded from `models_manifest.json`.
- Strict SHA-256 enforcement: no model with missing, empty, or placeholder `sha256`
  is installable in strict mode, and `verify_model_file()` raises `ModelIntegrityError`
  on any unpinned digest or checksum mismatch.
"""
from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
import hashlib
import hmac
import json
from pathlib import Path
import re
from typing import Any

SHA256_HEX_RE = re.compile(r"^[a-f0-9]{64}$")
DEFAULT_MANIFEST_PATH = Path(__file__).resolve().with_name("models_manifest.json")


class ModelIntegrityError(RuntimeError):
    """Raised when a model lacks a pinned SHA-256 digest or fails file checksum verification."""

    def __init__(
        self,
        message: str,
        *,
        code: str = "MODEL_INTEGRITY_ERROR",
        model_id: str = "",
        expected_sha256: str = "",
        actual_sha256: str = "",
    ) -> None:
        super().__init__(message)
        self.code = code
        self.model_id = model_id
        self.expected_sha256 = expected_sha256
        self.actual_sha256 = actual_sha256


def is_valid_sha256(digest: str | None) -> bool:
    """Return True iff `digest` is a non-placeholder 64-character lowercase hex SHA-256 string."""
    if not isinstance(digest, str):
        return False
    normalized = digest.strip().lower()
    if not SHA256_HEX_RE.fullmatch(normalized):
        return False
    # Reject trivial repeating placeholders like "0"*64 or "f"*64
    if len(set(normalized)) == 1:
        return False
    return True


def is_pinned_https_url(url: str | None) -> bool:
    """Return True iff `url` is a non-empty HTTPS download URL."""
    if not isinstance(url, str):
        return False
    clean = url.strip()
    return clean.startswith("https://") and len(clean) > len("https://a.b")


@dataclass(frozen=True)
class ModelFileSpec:
    filename: str
    url: str
    sha256: str
    size_bytes: int

    @property
    def is_pinned(self) -> bool:
        return is_valid_sha256(self.sha256)

    @property
    def is_installable(self) -> bool:
        return self.is_pinned and is_pinned_https_url(self.url)

    def to_dict(self) -> dict[str, Any]:
        return {
            "filename": self.filename,
            "url": self.url,
            "sha256": self.sha256,
            "sizeBytes": self.size_bytes,
            "pinned": self.is_pinned,
        }


@dataclass(frozen=True)
class ModelSpec:
    model_id: str
    feature: str
    runtime: str
    files: tuple[ModelFileSpec, ...]
    disk_mb: int
    ram_peak_mb: int
    min_profile: str
    license: str
    notes: str = ""

    @property
    def is_pinned(self) -> bool:
        return bool(self.files) and all(f.is_pinned for f in self.files)

    @property
    def is_installable(self) -> bool:
        return bool(self.files) and all(f.is_installable for f in self.files)

    def to_dict(self) -> dict[str, Any]:
        return {
            "modelId": self.model_id,
            "feature": self.feature,
            "runtime": self.runtime,
            "diskMb": self.disk_mb,
            "ramPeakMb": self.ram_peak_mb,
            "minProfile": self.min_profile,
            "license": self.license,
            "notes": self.notes,
            "pinned": self.is_pinned,
            "installable": self.is_installable,
            "files": [f.to_dict() for f in self.files],
        }


def compute_file_sha256(file_path: Path | str, *, chunk_size: int = 1024 * 1024) -> str:
    """Compute lowercase SHA-256 hex digest of a file in streaming chunks."""
    path = Path(file_path)
    hasher = hashlib.sha256()
    with path.open("rb") as fp:
        while True:
            chunk = fp.read(chunk_size)
            if not chunk:
                break
            hasher.update(chunk)
    return hasher.hexdigest().lower()


def load_model_registry(manifest_path: Path | str | None = None) -> dict[str, ModelSpec]:
    """Load the Studio model registry from JSON manifest."""
    path = Path(manifest_path) if manifest_path is not None else DEFAULT_MANIFEST_PATH
    raw = json.loads(path.read_text(encoding="utf-8"))
    models_raw = raw.get("models")
    if not isinstance(models_raw, list):
        raise ValueError(f"Invalid models manifest structure in {path}")

    registry: dict[str, ModelSpec] = {}
    for entry in models_raw:
        model_id = str(entry["model_id"]).strip()
        if not model_id:
            raise ValueError("Model entry is missing model_id")
        if model_id in registry:
            raise ValueError(f"Duplicate model_id in manifest: {model_id}")

        files_raw = entry.get("files") or []
        files = tuple(
            ModelFileSpec(
                filename=str(f["filename"]).strip(),
                url=str(f.get("url") or "").strip(),
                sha256=str(f.get("sha256") or "").strip().lower(),
                size_bytes=int(f.get("size_bytes") or 0),
            )
            for f in files_raw
        )
        registry[model_id] = ModelSpec(
            model_id=model_id,
            feature=str(entry.get("feature") or "").strip(),
            runtime=str(entry.get("runtime") or "onnxruntime_cpu").strip(),
            files=files,
            disk_mb=int(entry.get("disk_mb") or 0),
            ram_peak_mb=int(entry.get("ram_peak_mb") or 0),
            min_profile=str(entry.get("min_profile") or "balanced").strip(),
            license=str(entry.get("license") or "unknown").strip(),
            notes=str(entry.get("notes") or "").strip(),
        )
    return registry


MODEL_REGISTRY: dict[str, ModelSpec] = load_model_registry()


def get_model_spec(
    model_id: str,
    *,
    registry: Mapping[str, ModelSpec] | None = None,
) -> ModelSpec | None:
    source = registry if registry is not None else MODEL_REGISTRY
    return source.get(model_id)


def verify_model_file(
    model_id: str,
    file_path: Path | str,
    *,
    filename: str | None = None,
    registry: Mapping[str, ModelSpec] | None = None,
) -> str:
    """Verify `file_path` against the pinned SHA-256 digest of `model_id`.

    Raises `ModelIntegrityError` if:
    - `model_id` is unknown;
    - target file does not exist on disk;
    - the model's expected SHA-256 is missing, empty, or a placeholder;
    - the computed SHA-256 does not match the pinned digest.
    """
    source = registry if registry is not None else MODEL_REGISTRY
    spec = source.get(model_id)
    if spec is None:
        raise ModelIntegrityError(
            f"Unknown model_id '{model_id}'.",
            code="MODEL_NOT_FOUND",
            model_id=model_id,
        )

    path = Path(file_path)
    if not path.is_file():
        raise ModelIntegrityError(
            f"Model file does not exist for '{model_id}': {path.name}",
            code="MODEL_FILE_MISSING",
            model_id=model_id,
        )

    target_name = filename or path.name
    file_spec: ModelFileSpec | None = None
    for candidate in spec.files:
        if candidate.filename == target_name:
            file_spec = candidate
            break
    if file_spec is None:
        if len(spec.files) == 1:
            file_spec = spec.files[0]
        else:
            raise ModelIntegrityError(
                f"File '{target_name}' is not registered for multi-file model '{model_id}'.",
                code="MODEL_FILE_UNREGISTERED",
                model_id=model_id,
            )

    expected = file_spec.sha256.strip().lower()
    if not is_valid_sha256(expected):
        raise ModelIntegrityError(
            f"Model '{model_id}' ({file_spec.filename}) does not have a pinned SHA-256 digest.",
            code="MODEL_SHA256_NOT_PINNED",
            model_id=model_id,
            expected_sha256=expected,
        )

    actual = compute_file_sha256(path)
    if not hmac.compare_digest(actual, expected):
        raise ModelIntegrityError(
            f"SHA-256 mismatch for model '{model_id}' ({file_spec.filename}).",
            code="MODEL_SHA256_MISMATCH",
            model_id=model_id,
            expected_sha256=expected,
            actual_sha256=actual,
        )

    return actual


def list_models(*, registry: Mapping[str, ModelSpec] | None = None) -> list[dict[str, Any]]:
    source = registry if registry is not None else MODEL_REGISTRY
    return [spec.to_dict() for spec in source.values()]
