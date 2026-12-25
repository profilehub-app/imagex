"""Opt-in, on-demand local ONNX visual thumbnail safety classifier.

Never imported or executed unless the user explicitly enables the optional
visual classifier under Safe Mode -> Advanced Policies and downloads the model.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import math
import os
from pathlib import Path
import threading
from typing import Any, Callable

import httpx

from ..core import runtime_paths

DEFAULT_MODEL_URL = (
    "https://huggingface.co/AdamCodd/vit-base-nsfw-detector/resolve/main/onnx/model_quantized.onnx"
)
MODEL_IMAGE_SIZE = 384
MODEL_MEAN = (0.5, 0.5, 0.5)
MODEL_STD = (0.5, 0.5, 0.5)
MODEL_FILENAME = "nsfw_detector_quantized.onnx"
CACHE_FILENAME = "content_safety_visual_cache.json"


def is_onnx_runtime_available() -> bool:
    """Return True when Pillow, NumPy, and onnxruntime are importable."""
    try:
        import numpy  # noqa: F401
        import onnxruntime  # noqa: F401
        from PIL import Image  # noqa: F401
        return True
    except Exception:
        return False


def _preprocess_image(path: Path) -> Any:
    """Load and preprocess an image into (1, 3, 384, 384) float32 NCHW tensor."""
    import numpy as np
    from PIL import Image

    with Image.open(path) as img:
        rgb = img.convert("RGB").resize(
            (MODEL_IMAGE_SIZE, MODEL_IMAGE_SIZE),
            Image.Resampling.BILINEAR,
        )
        arr = np.asarray(rgb, dtype=np.float32) / 255.0
    mean = np.array(MODEL_MEAN, dtype=np.float32)
    std = np.array(MODEL_STD, dtype=np.float32)
    arr = (arr - mean) / std
    chw = np.transpose(arr, (2, 0, 1))
    return np.expand_dims(chw, axis=0).astype(np.float32)


def _softmax_nsfw_score(logits: Any) -> float:
    """Convert raw 2-class [sfw, nsfw] logits into an NSFW probability in [0, 1]."""
    vals = [float(x) for x in logits]
    if len(vals) < 2:
        return 0.0
    m = max(vals)
    exps = [math.exp(v - m) for v in vals]
    denom = sum(exps) or 1.0
    return float(exps[1] / denom)


class VisualContentSafetyClassifier:
    """Manages optional ONNX model download, thumbnail scanning, and cached verdicts."""

    def __init__(self, data_dir: Path | None = None) -> None:
        base_data = Path(data_dir) if data_dir is not None else (runtime_paths.get_app_base_dir() / "data")
        self.data_dir = base_data
        self.model_dir = base_data / "models" / "content_safety"
        self.model_path = self.model_dir / MODEL_FILENAME
        self.cache_path = base_data / CACHE_FILENAME
        self._lock = threading.RLock()
        self._session: Any = None
        self._input_name: str | None = None
        self._cache: dict[str, dict[str, Any]] = {}
        self._downloading = False
        self._download_progress = 0.0
        self._download_error: str | None = None
        self._scanning = False
        self._scan_processed = 0
        self._scan_total = 0
        self._load_cache()

    def _load_cache(self) -> None:
        with self._lock:
            if not self.cache_path.is_file():
                self._cache = {}
                return
            try:
                raw = json.loads(self.cache_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    self._cache = {
                        str(k): {
                            "mtime_ns": int(v.get("mtime_ns") or 0),
                            "nsfw_score": float(v.get("nsfw_score") or 0.0),
                        }
                        for k, v in raw.items()
                        if isinstance(v, dict)
                    }
            except Exception:
                self._cache = {}

    def _save_cache(self) -> None:
        with self._lock:
            self.cache_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.cache_path.with_name(f"{self.cache_path.name}.{os.getpid()}.tmp")
            tmp.write_text(json.dumps(self._cache, separators=(",", ":")), encoding="utf-8")
            os.replace(tmp, self.cache_path)

    def _cache_key(self, thumb_path: Path | str) -> str:
        return os.path.normcase(os.path.abspath(str(thumb_path)))

    def get_cached_verdict(self, thumb_path: Path | str | None, *, threshold: float = 0.80) -> bool | None:
        """Return True/False if a valid cached visual verdict exists for thumb_path, else None."""
        if not thumb_path:
            return None
        p = Path(thumb_path)
        key = self._cache_key(p)
        with self._lock:
            entry = self._cache.get(key)
        if not entry:
            return None
        try:
            if not p.is_file() or p.stat().st_mtime_ns != entry["mtime_ns"]:
                return None
        except OSError:
            return None
        return float(entry["nsfw_score"]) >= float(threshold)

    def get_status(self, *, threshold: float = 0.80) -> dict[str, Any]:
        with self._lock:
            installed = self.model_path.is_file()
            size_bytes = self.model_path.stat().st_size if installed else 0
            flagged = sum(1 for v in self._cache.values() if float(v.get("nsfw_score") or 0.0) >= threshold)
            return {
                "runtimeAvailable": is_onnx_runtime_available(),
                "modelInstalled": installed,
                "modelSizeBytes": size_bytes,
                "downloading": self._downloading,
                "downloadProgress": round(float(self._download_progress), 4),
                "downloadError": self._download_error,
                "scanning": self._scanning,
                "scanProcessed": self._scan_processed,
                "scanTotal": self._scan_total,
                "cachedCount": len(self._cache),
                "flaggedCount": flagged,
            }

    async def download_model(self) -> dict[str, Any]:
        """Download the quantized ONNX NSFW model on demand into data/models/content_safety/."""
        with self._lock:
            if self._downloading:
                return self.get_status()
            if self.model_path.is_file() and self.model_path.stat().st_size > 1024:
                self._download_progress = 1.0
                self._download_error = None
                return self.get_status()
            self._downloading = True
            self._download_progress = 0.0
            self._download_error = None

        model_url = os.environ.get("IMAGEX_SAFETY_VISUAL_MODEL_URL", "").strip() or DEFAULT_MODEL_URL
        expected_sha = os.environ.get("IMAGEX_SAFETY_VISUAL_MODEL_SHA256", "").strip().lower()
        self.model_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = self.model_path.with_name(f"{MODEL_FILENAME}.{os.getpid()}.tmp")
        hasher = hashlib.sha256()

        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(120.0, connect=15.0), follow_redirects=True) as client:
                async with client.stream("GET", model_url) as resp:
                    if resp.status_code != 200:
                        raise RuntimeError(f"Model download failed with HTTP {resp.status_code}")
                    total = int(resp.headers.get("content-length") or 0)
                    received = 0
                    with open(tmp_path, "wb") as fp:
                        async for chunk in resp.aiter_bytes(chunk_size=262144):
                            if not chunk:
                                continue
                            fp.write(chunk)
                            hasher.update(chunk)
                            received += len(chunk)
                            if total > 0:
                                with self._lock:
                                    self._download_progress = min(0.99, received / total)
            if expected_sha and hasher.hexdigest().lower() != expected_sha:
                raise ValueError("Downloaded model SHA-256 verification failed.")
            os.replace(tmp_path, self.model_path)
            with self._lock:
                self._download_progress = 1.0
                self._download_error = None
            return self.get_status()
        except Exception as exc:
            if tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
            with self._lock:
                self._download_error = str(exc)
            raise
        finally:
            with self._lock:
                self._downloading = False

    def delete_model(self) -> dict[str, Any]:
        """Remove downloaded ONNX model and clear cached visual verdicts."""
        with self._lock:
            self._session = None
            self._input_name = None
            self._cache = {}
            self._download_progress = 0.0
            self._download_error = None
            for target in (self.model_path, self.cache_path):
                if target.exists():
                    try:
                        target.unlink()
                    except OSError:
                        pass
            return self.get_status()

    def _ensure_session(self) -> tuple[Any, str]:
        with self._lock:
            if self._session is not None and self._input_name is not None:
                return self._session, self._input_name
            if not self.model_path.is_file():
                raise RuntimeError("Visual classifier model is not installed.")
            if not is_onnx_runtime_available():
                raise RuntimeError("onnxruntime is not available in this runtime.")
            import onnxruntime as ort

            opts = ort.SessionOptions()
            opts.intra_op_num_threads = max(1, min(4, os.cpu_count() or 2))
            sess = ort.InferenceSession(str(self.model_path), sess_options=opts, providers=["CPUExecutionProvider"])
            self._session = sess
            self._input_name = sess.get_inputs()[0].name
            return sess, self._input_name

    def score_image(self, path: Path) -> float:
        """Run local ONNX inference on one image file and cache its NSFW score."""
        sess, input_name = self._ensure_session()
        tensor = _preprocess_image(path)
        outputs = sess.run(None, {input_name: tensor})
        score = _softmax_nsfw_score(outputs[0][0])
        mtime_ns = path.stat().st_mtime_ns
        key = self._cache_key(path)
        with self._lock:
            self._cache[key] = {"mtime_ns": mtime_ns, "nsfw_score": score}
        return score

    def start_background_scan(
        self,
        candidate_paths: list[Path],
        *,
        on_complete: Callable[[], None] | None = None,
    ) -> dict[str, Any]:
        """Scan uncached candidate thumbnail files in a background daemon thread."""
        self._ensure_session()
        pending: list[Path] = []
        for p in candidate_paths:
            try:
                if not p.is_file():
                    continue
                mtime_ns = p.stat().st_mtime_ns
            except OSError:
                continue
            key = self._cache_key(p)
            with self._lock:
                existing = self._cache.get(key)
            if existing and existing.get("mtime_ns") == mtime_ns:
                continue
            pending.append(p)

        with self._lock:
            if self._scanning:
                return self.get_status()
            if not pending:
                return self.get_status()
            self._scanning = True
            self._scan_processed = 0
            self._scan_total = len(pending)

        def _worker() -> None:
            try:
                for idx, p in enumerate(pending, start=1):
                    try:
                        self.score_image(p)
                    except Exception:
                        pass
                    with self._lock:
                        self._scan_processed = idx
                    if idx % 25 == 0:
                        try:
                            self._save_cache()
                        except Exception:
                            pass
                try:
                    self._save_cache()
                except Exception:
                    pass
                if on_complete is not None:
                    try:
                        on_complete()
                    except Exception:
                        pass
            finally:
                with self._lock:
                    self._scanning = False

        threading.Thread(target=_worker, name="SafetyVisualScan", daemon=True).start()
        return self.get_status()


_VISUAL_LOCK = threading.Lock()
_VISUAL_INSTANCES: dict[Path, VisualContentSafetyClassifier] = {}


def get_visual_classifier(data_dir: Path | None = None) -> VisualContentSafetyClassifier:
    base_dir = (
        Path(data_dir) if data_dir is not None else (runtime_paths.get_app_base_dir() / "data")
    ).resolve()
    with _VISUAL_LOCK:
        inst = _VISUAL_INSTANCES.get(base_dir)
        if inst is None:
            inst = VisualContentSafetyClassifier(data_dir=base_dir)
            _VISUAL_INSTANCES[base_dir] = inst
        return inst


def reset_visual_classifier_singleton() -> None:
    with _VISUAL_LOCK:
        _VISUAL_INSTANCES.clear()
