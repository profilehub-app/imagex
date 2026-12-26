from pathlib import Path
import base64
import pytest
import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from src.server.web_push_crypto import (
    load_or_create_vapid_keys,
    build_vapid_headers,
    encrypt_web_push_payload,
)
from src.server.push_dispatchers import (
    build_external_push_payload,
    send_web_push,
    send_ntfy,
)


def test_vapid_keys_persist_and_recover_from_corrupt_file(tmp_path: Path):
    key_file = tmp_path / "vapid_keys.json"
    first = load_or_create_vapid_keys(key_file)
    second = load_or_create_vapid_keys(key_file)
    assert first.public_key_b64 == second.public_key_b64
    assert len(base64.urlsafe_b64decode(first.public_key_b64 + "==")) == 65

    key_file.write_text("{corrupt json", encoding="utf-8")
    recovered = load_or_create_vapid_keys(key_file)
    assert len(base64.urlsafe_b64decode(recovered.public_key_b64 + "==")) == 65


def test_vapid_headers_and_aes128gcm_encryption(tmp_path: Path):
    vapid = load_or_create_vapid_keys(tmp_path / "vapid.json")
    headers = build_vapid_headers("https://push.example/sub/123", vapid)
    assert headers["Authorization"].startswith("vapid t=")
    assert f", k={vapid.public_key_b64}" in headers["Authorization"]
    assert headers["Content-Encoding"] == "aes128gcm"

    sub_priv = ec.generate_private_key(ec.SECP256R1())
    pub_bytes = sub_priv.public_key().public_bytes(
        encoding=serialization.Encoding.X962, format=serialization.PublicFormat.UncompressedPoint
    )
    p256dh = base64.urlsafe_b64encode(pub_bytes).rstrip(b"=").decode()
    auth_raw = b"0123456789abcdef"
    auth = base64.urlsafe_b64encode(auth_raw).rstrip(b"=").decode()
    encrypted = encrypt_web_push_payload(b'{"title":"Hi"}', p256dh, auth)
    assert len(encrypted) > 86  # 16 salt + 4 rs + 1 idlen + 65 key + ciphertext + 16 tag

    # Verify real RFC 8291 decryption with subscriber private key
    salt = encrypted[:16]
    idlen = encrypted[20]
    as_pub_bytes = encrypted[21 : 21 + idlen]
    ciphertext = encrypted[21 + idlen :]
    as_pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), as_pub_bytes)
    shared = sub_priv.exchange(ec.ECDH(), as_pub)
    ikm = HKDF(hashes.SHA256(), 32, auth_raw, b"WebPush: info\x00" + pub_bytes + as_pub_bytes).derive(shared)
    cek = HKDF(hashes.SHA256(), 16, salt, b"Content-Encoding: aes128gcm\x00").derive(ikm)
    nonce = HKDF(hashes.SHA256(), 12, salt, b"Content-Encoding: nonce\x00").derive(ikm)
    plaintext = AESGCM(cek).decrypt(nonce, ciphertext, None)
    assert plaintext == b'{"title":"Hi"}\x02'


def test_discreet_payload_strips_creator_details():
    item = {
        "id": "n1",
        "category": "creator",
        "title": "Artist Name",
        "message": "Posted 2 new items",
        "creatorUrl": "https://portal.example/artist",
    }
    discreet_en = build_external_push_payload(item, discreet=True, language="en-US")
    assert "Artist Name" not in discreet_en["title"]
    assert "Artist Name" not in discreet_en["body"]
    assert discreet_en["url"] == "/#/timeline-preview"

    normal = build_external_push_payload(item, discreet=False, language="en-US")
    assert normal["title"] == "Artist Name"
    assert "portal.example" in normal["url"]


@pytest.mark.asyncio
async def test_send_web_push_marks_410_as_expired(tmp_path: Path):
    vapid = load_or_create_vapid_keys(tmp_path / "vapid.json")
    sub_priv = ec.generate_private_key(ec.SECP256R1())
    pub_bytes = sub_priv.public_key().public_bytes(
        encoding=serialization.Encoding.X962, format=serialization.PublicFormat.UncompressedPoint
    )
    sub = {
        "endpoint": "https://push.example/gone",
        "keys": {
            "p256dh": base64.urlsafe_b64encode(pub_bytes).rstrip(b"=").decode(),
            "auth": base64.urlsafe_b64encode(b"0123456789abcdef").rstrip(b"=").decode(),
        },
    }
    transport = httpx.MockTransport(lambda req: httpx.Response(410))
    async with httpx.AsyncClient(transport=transport) as client:
        res = await send_web_push(sub, {"title": "Hi", "body": "Test"}, vapid, client=client)
    assert res.ok is False
    assert res.expired is True
    assert res.status_code == 410


@pytest.mark.asyncio
async def test_send_ntfy_uses_optional_bearer_and_omits_click_header():
    captured = {}

    def handler(req: httpx.Request):
        captured["url"] = str(req.url)
        captured["headers"] = dict(req.headers)
        captured["body"] = req.content.decode("utf-8")
        return httpx.Response(200)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        res = await send_ntfy(
            "https://ntfy.example",
            "imagex-secret",
            "Hello",
            "World",
            token="tok123",
            client=client,
        )
    assert res.ok is True
    assert captured["url"] == "https://ntfy.example/imagex-secret"
    assert captured["headers"]["authorization"] == "Bearer tok123"
    assert "click" not in captured["headers"]
    assert captured["body"] == "World"


@pytest.mark.asyncio
async def test_send_ntfy_handles_non_ascii_title_and_unreachable_host():
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda req: httpx.Response(200))) as ok_client:
        res = await send_ntfy(
            "https://ntfy.example",
            "imagex-secret",
            "Atualização disponível",
            "Nova versão!",
            client=ok_client,
        )
        assert res.ok is True

    def raise_err(req: httpx.Request):
        raise httpx.ConnectError("unreachable", request=req)

    async with httpx.AsyncClient(transport=httpx.MockTransport(raise_err)) as err_client:
        res = await send_ntfy("https://ntfy.example", "imagex-secret", "Hi", "Body", client=err_client)
        assert res.ok is False
        assert res.error
