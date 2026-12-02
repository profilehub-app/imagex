#!/usr/bin/env python3
"""Start the ISOLATED Music Lab LAN HTTPS server for iPhone/Android PWA offline testing (A8).

Security posture:
  - Runs `src.server.music_lan_app:create_default_lan_app --factory` (NOT the full ImageX server),
    exposing ONLY the Music Lab API (/api/music/*) and static PWA shell files.
  - Binds directly to the detected/specified private LAN IP (`--host <lan_ip>`), NOT `0.0.0.0`.
  - Rejects non-private IPs and proxy headers globally (404), requires a >=24-char pairing token,
    and uses trusted HTTPS via mkcert (or user-provided --certfile/--keyfile).
"""
from __future__ import annotations

import argparse
import ipaddress
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CERT_DIR = REPO_ROOT / "data" / "music" / "certs"


def detect_private_lan_ip() -> str | None:
    """Best-effort detection of the primary private LAN IPv4 address."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("192.0.2.1", 80))
            candidate = sock.getsockname()[0]
        ip = ipaddress.ip_address(candidate)
        if ip.is_private and not ip.is_loopback:
            return candidate
    except OSError:
        return None
    return None


def ensure_mkcert_certificate(lan_ip: str, cert_dir: Path) -> tuple[Path, Path, Path | None]:
    """Generate (or reuse) a mkcert SAN certificate for lan_ip + localhost."""
    mkcert = shutil.which("mkcert")
    if not mkcert:
        raise RuntimeError(
            "mkcert not found in PATH. Install mkcert (e.g. `winget install FiloSottile.mkcert` "
            "or `choco install mkcert`), run `mkcert -install`, or pass --certfile and --keyfile."
        )
    cert_dir.mkdir(parents=True, exist_ok=True)
    safe_ip = lan_ip.replace(":", "_")
    cert_file = cert_dir / f"imagex-lan-{safe_ip}.pem"
    key_file = cert_dir / f"imagex-lan-{safe_ip}-key.pem"

    if not (cert_file.is_file() and key_file.is_file()):
        subprocess.run(
            [
                mkcert,
                "-cert-file", str(cert_file),
                "-key-file", str(key_file),
                lan_ip, "localhost", "127.0.0.1", "::1",
            ],
            check=True,
        )

    ca_root: Path | None = None
    res = subprocess.run([mkcert, "-CAROOT"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    if res.returncode == 0 and res.stdout.strip():
        candidate_ca = Path(res.stdout.strip()) / "rootCA.pem"
        if candidate_ca.is_file():
            ca_root = candidate_ca
    return cert_file, key_file, ca_root


def build_uvicorn_command(bind_host: str, port: int, certfile: Path, keyfile: Path) -> list[str]:
    return [
        sys.executable, "-m", "uvicorn",
        "src.server.music_lan_app:create_default_lan_app",
        "--factory",
        "--host", bind_host,
        "--port", str(port),
        "--ssl-certfile", str(certfile),
        "--ssl-keyfile", str(keyfile),
    ]


def main() -> int:
    parser = argparse.ArgumentParser(description="Start ISOLATED IMAGEX Music Lab over trusted LAN HTTPS (A8)")
    parser.add_argument("--ip", default="", help="Private LAN IPv4 address to bind (auto-detected if omitted)")
    parser.add_argument("--port", type=int, default=61084, help="HTTPS port (default: 61084)")
    parser.add_argument("--token", default="", help="LAN pairing token (>=24 chars; auto-generated if omitted)")
    parser.add_argument("--certfile", type=Path, help="Existing PEM certificate file (skips mkcert)")
    parser.add_argument("--keyfile", type=Path, help="Existing PEM private key file (skips mkcert)")
    parser.add_argument("--dry-run", action="store_true", help="Print resolved command and exit without starting uvicorn")
    args = parser.parse_args()

    lan_ip = args.ip.strip() or detect_private_lan_ip() or ""
    if not lan_ip:
        print("[ERROR] Could not detect a private LAN IP. Pass --ip <192.168.x.x> explicitly.", file=sys.stderr)
        return 1
    ip_obj = ipaddress.ip_address(lan_ip)
    if not (ip_obj.is_private or ip_obj.is_loopback):
        print(f"[ERROR] Refusing non-private IP address: {lan_ip}", file=sys.stderr)
        return 1

    dist_index = REPO_ROOT / "frontend-mobile-preview" / "dist" / "index.html"
    if not args.dry_run and not dist_index.is_file():
        print("[ERROR] Frontend build not found. Run `npm run build` inside frontend-mobile-preview first.", file=sys.stderr)
        return 1

    ca_root: Path | None = None
    if args.certfile and args.keyfile:
        certfile, keyfile = args.certfile.resolve(), args.keyfile.resolve()
        if not certfile.is_file() or not keyfile.is_file():
            print("[ERROR] Provided --certfile or --keyfile does not exist.", file=sys.stderr)
            return 1
    else:
        try:
            certfile, keyfile, ca_root = ensure_mkcert_certificate(lan_ip, DEFAULT_CERT_DIR)
        except (RuntimeError, subprocess.CalledProcessError) as exc:
            print(f"[ERROR] {exc}", file=sys.stderr)
            return 1

    token = args.token.strip() or os.getenv("IMAGEX_MUSIC_LAN_TOKEN", "").strip() or secrets.token_urlsafe(24)
    if len(token) < 24:
        print("[ERROR] IMAGEX_MUSIC_LAN_TOKEN must be at least 24 characters.", file=sys.stderr)
        return 1

    cmd = build_uvicorn_command(lan_ip, args.port, certfile, keyfile)
    print("=== IMAGEX Music Lab — Isolated LAN HTTPS Server ===")
    print("  Exposed Scope       : Music Lab PWA shell + /api/music/* ONLY (main ImageX APIs disabled)")
    print(f"  Bind Interface      : {lan_ip}:{args.port} (private LAN only, NOT 0.0.0.0)")
    print(f"  iPhone / Mobile URL : https://{lan_ip}:{args.port}/#/music-lab")
    print(f"  LAN Pairing Token   : {token}")
    print(f"  Certificate         : {certfile}")
    if ca_root:
        print(f"  mkcert Root CA      : {ca_root}")
        print("  iPhone one-time trust:")
        print("    1) Copy/AirDrop rootCA.pem to iPhone -> Settings -> Profile Downloaded -> Install")
        print("    2) Settings -> General -> About -> Certificate Trust Settings -> Enable full trust")

    if args.dry_run:
        print("  Command (dry-run)   :", " ".join(cmd))
        return 0

    env = {
        **os.environ,
        "IMAGEX_MUSIC_LAB": "1",
        "IMAGEX_MUSIC_LAN_TOKEN": token,
        "IMAGEX_MUSICBRAINZ_USER_AGENT": os.getenv(
            "IMAGEX_MUSICBRAINZ_USER_AGENT",
            "ImageX-MusicLab/1.0 (https://github.com/profilehub-app/imagex)",
        ),
    }
    return subprocess.call(cmd, cwd=REPO_ROOT, env=env)


if __name__ == "__main__":
    raise SystemExit(main())
