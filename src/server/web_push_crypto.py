"""Local VAPID P-256 keypair storage, RFC 8292 JWT signing, and RFC 8291 Web Push encryption."""

from __future__ import annotations

import base64
from dataclasses import dataclass
import json
import os
from pathlib import Path
import struct
import tempfile
import time
from urllib.parse import urlsplit

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

_RECORD_SIZE = 4096
_MAX_PLAINTEXT_CHUNK = _RECORD_SIZE - 17  # 16-byte GCM tag + 1-byte delimiter


def _b64u_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64u_decode(text: str) -> bytes:
    cleaned = (text or "").strip()
    padding = "=" * (-len(cleaned) % 4)
    return base64.urlsafe_b64decode(cleaned + padding)


@dataclass(frozen=True)
class VapidKeyPair:
    """P-256 VAPID keypair stored locally on the user's PC."""

    public_key_b64: str
    private_pem: str


def _generate_vapid_keypair() -> VapidKeyPair:
    private_key = ec.generate_private_key(ec.SECP256R1())
    pub_bytes = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )
    pem_bytes = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    return VapidKeyPair(
        public_key_b64=_b64u_encode(pub_bytes),
        private_pem=pem_bytes.decode("utf-8"),
    )


def _atomic_write_json(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".vapid_", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, path)
    finally:
        if os.path.exists(tmp_name):
            try:
                os.remove(tmp_name)
            except OSError:
                pass


def load_or_create_vapid_keys(path: Path) -> VapidKeyPair:
    """Load persisted local VAPID keys or regenerate cleanly if missing or corrupted."""
    if path.exists():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            pub = data.get("public_key_b64")
            pem = data.get("private_pem")
            if isinstance(pub, str) and isinstance(pem, str) and len(_b64u_decode(pub)) == 65:
                serialization.load_pem_private_key(pem.encode("utf-8"), password=None)
                return VapidKeyPair(public_key_b64=pub, private_pem=pem)
        except Exception:
            pass

    pair = _generate_vapid_keypair()
    _atomic_write_json(
        path,
        {
            "public_key_b64": pair.public_key_b64,
            "private_pem": pair.private_pem,
        },
    )
    return pair


def build_vapid_headers(
    endpoint: str,
    vapid: VapidKeyPair,
    subject: str = "mailto:local@imagex.invalid",
    ttl: int = 86400,
) -> dict[str, str]:
    """Build RFC 8292 VAPID Authorization and Web Push content headers for an endpoint."""
    parsed = urlsplit((endpoint or "").strip())
    if parsed.scheme != "https" or not parsed.netloc:
        raise ValueError("Web Push endpoint must be a valid https:// URL")

    audience = f"{parsed.scheme}://{parsed.netloc}"
    header_b64 = _b64u_encode(json.dumps({"typ": "JWT", "alg": "ES256"}, separators=(",", ":")).encode("utf-8"))
    claims_b64 = _b64u_encode(
        json.dumps(
            {
                "aud": audience,
                "exp": int(time.time()) + 43200,
                "sub": subject,
            },
            separators=(",", ":"),
        ).encode("utf-8")
    )
    signing_input = f"{header_b64}.{claims_b64}".encode("ascii")

    private_key = serialization.load_pem_private_key(vapid.private_pem.encode("utf-8"), password=None)
    der_sig = private_key.sign(signing_input, ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(der_sig)
    raw_sig = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    jwt_token = f"{header_b64}.{claims_b64}.{_b64u_encode(raw_sig)}"

    return {
        "Authorization": f"vapid t={jwt_token}, k={vapid.public_key_b64}",
        "TTL": str(max(0, int(ttl))),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        "Urgency": "normal",
    }


def _xor_nonce(base_nonce: bytes, seq: int) -> bytes:
    seq_bytes = seq.to_bytes(12, "big")
    return bytes(a ^ b for a, b in zip(base_nonce, seq_bytes))


def encrypt_web_push_payload(payload: bytes, p256dh_b64: str, auth_b64: str) -> bytes:
    """Encrypt a Web Push message using RFC 8291 (aes128gcm)."""
    ua_public_bytes = _b64u_decode(p256dh_b64)
    auth_secret = _b64u_decode(auth_b64)
    if len(ua_public_bytes) != 65 or len(auth_secret) < 16:
        raise ValueError("Invalid Web Push subscription encryption keys")

    ua_public_key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_public_bytes)
    as_private_key = ec.generate_private_key(ec.SECP256R1())
    as_public_bytes = as_private_key.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )

    ecdh_secret = as_private_key.exchange(ec.ECDH(), ua_public_key)
    key_info = b"WebPush: info\x00" + ua_public_bytes + as_public_bytes
    ikm = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=auth_secret,
        info=key_info,
    ).derive(ecdh_secret)

    salt = os.urandom(16)
    cek = HKDF(
        algorithm=hashes.SHA256(),
        length=16,
        salt=salt,
        info=b"Content-Encoding: aes128gcm\x00",
    ).derive(ikm)
    base_nonce = HKDF(
        algorithm=hashes.SHA256(),
        length=12,
        salt=salt,
        info=b"Content-Encoding: nonce\x00",
    ).derive(ikm)

    aesgcm = AESGCM(cek)
    header = salt + struct.pack(">I", _RECORD_SIZE) + bytes([len(as_public_bytes)]) + as_public_bytes
    if not payload:
        ciphertext = aesgcm.encrypt(base_nonce, b"\x02", None)
        return header + ciphertext

    chunks = [payload[i : i + _MAX_PLAINTEXT_CHUNK] for i in range(0, len(payload), _MAX_PLAINTEXT_CHUNK)]
    encrypted_records = bytearray()
    last_idx = len(chunks) - 1
    for idx, chunk in enumerate(chunks):
        delimiter = b"\x02" if idx == last_idx else b"\x01"
        encrypted_records.extend(aesgcm.encrypt(_xor_nonce(base_nonce, idx), chunk + delimiter, None))

    return header + bytes(encrypted_records)
