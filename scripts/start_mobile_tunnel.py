"""Cloudflare Quick Tunnel for a running ImageX server, with a private tap-to-open link."""

import hmac
import os
from pathlib import Path
import queue
import re
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
from urllib.request import urlopen

import httpx
import uvicorn
from starlette.requests import Request
from starlette.responses import HTMLResponse, PlainTextResponse, StreamingResponse

UPSTREAM = "http://127.0.0.1:8100"
MUSIC_IMPORT_POST_PATHS = {"/api/music/imports/preview", "/api/music/imports"}
COOKIE_NAME = "__Host-imagex_tunnel"
HOST_RE = re.compile(r"[a-z0-9-]+\.trycloudflare\.com")
URL_RE = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com")
HOP_HEADERS = {
    b"connection", b"keep-alive", b"proxy-authenticate", b"proxy-authorization",
    b"proxy-connection", b"te", b"trailer", b"transfer-encoding", b"upgrade",
}
PRIVATE_HEADERS = {
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
}
LANDING = """<!doctype html><html lang="pt-BR"><meta charset="utf-8">
<title>ImageX</title>
<meta http-equiv="refresh" content="1; url=/#/profile-hub">
<p><a href="/#/profile-hub">Abrir a Timeline</a></p>
<script>location.replace("/#/profile-hub");</script></html>"""


def header_bytes(message, exclude):
    connection_headers = {
        part.strip().lower()
        for key, value in message
        if key.lower() == b"connection"
        for part in value.split(b",")
    }
    return [
        (key.lower(), value) for key, value in message
        if key.lower() not in HOP_HEADERS | connection_headers | exclude
    ]


class MobileGate:
    def __init__(self):
        self.link_key = secrets.token_urlsafe(32)
        self.session_key = secrets.token_urlsafe(32)

    async def __call__(self, scope, receive, send):
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        request = Request(scope, receive)
        host = request.headers.get("host", "").lower()

        async def respond(response):
            await response(scope, receive, send)

        if not HOST_RE.fullmatch(host):
            return await respond(PlainTextResponse("Endereço inválido.", 404, PRIVATE_HEADERS))

        path = scope["path"]
        if request.method == "GET" and path.startswith("/abrir/"):
            key = path[len("/abrir/"):]
            if key.isascii() and hmac.compare_digest(key, self.link_key):
                response = HTMLResponse(LANDING, headers=PRIVATE_HEADERS)
                response.set_cookie(
                    COOKIE_NAME, self.session_key, max_age=43200, path="/",
                    secure=True, httponly=True, samesite="lax",
                )
                return await respond(response)

        cookie = request.cookies.get(COOKIE_NAME, "")
        if not cookie.isascii() or not hmac.compare_digest(cookie, self.session_key):
            return await respond(PlainTextResponse(
                "Abra o link completo mostrado na janela do Cloudflare.", 403, PRIVATE_HEADERS,
            ))
        if request.method not in {"GET", "HEAD", "OPTIONS"} and (
            request.headers.get("origin") not in (None, "https://" + host)
            or request.headers.get("sec-fetch-site") == "cross-site"
        ):
            return await respond(PlainTextResponse("Origem não autorizada.", 403, PRIVATE_HEADERS))

        path = scope["raw_path"].decode("ascii")
        query = scope["query_string"].decode("ascii")
        url = UPSTREAM + path + ("?" + query if query else "")
        translate_music_origin = (
            request.method == "POST"
            and path in MUSIC_IMPORT_POST_PATHS
            and request.headers.getlist("origin") == ["https://" + host]
            and request.headers.get("sec-fetch-site") in (None, "same-origin")
        )
        headers = [
            (key, value) for key, value in header_bytes(
                scope["headers"], {b"host", b"cookie", b"authorization", b"expect", b"origin"},
            )
            if not key.startswith((b"cf-", b"x-forwarded-"))
        ]
        if translate_music_origin:
            # The authenticated browser origin was checked at the tunnel boundary.
            headers.append((b"origin", UPSTREAM.encode("ascii")))
        client = httpx.AsyncClient(
            follow_redirects=False, trust_env=False, timeout=httpx.Timeout(20, read=None),
        )
        try:
            content = request.stream() if request.method not in {"GET", "HEAD"} else None
            upstream = await client.send(
                client.build_request(request.method, url, headers=headers, content=content),
                stream=True,
            )
        except httpx.HTTPError:
            await client.aclose()
            return await respond(PlainTextResponse(
                "O servidor ImageX não está respondendo no PC.", 502, PRIVATE_HEADERS,
            ))
        except BaseException:
            await client.aclose()
            raise

        async def finish():
            await upstream.aclose()
            await client.aclose()

        response = StreamingResponse(
            upstream.aiter_raw(), status_code=upstream.status_code,
            headers=PRIVATE_HEADERS,
        )
        for key, value in header_bytes(upstream.headers.raw, {
            b"cache-control", b"referrer-policy", b"x-robots-tag", b"set-cookie", b"server", b"date",
        }):
            if key == b"location" and value.startswith(UPSTREAM.encode() + b"/"):
                value = value[len(UPSTREAM):]
            response.raw_headers.append((key, value))
        try:
            await respond(response)
        finally:
            await finish()


def find_cloudflared():
    executable = shutil.which("cloudflared")
    if executable:
        return executable
    for key in ("ProgramFiles(x86)", "ProgramFiles"):
        directory = os.environ.get(key)
        if directory:
            candidate = Path(directory) / "cloudflared" / "cloudflared.exe"
            if candidate.is_file():
                return str(candidate)
    return None


def wait_for_imagex():
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        try:
            with urlopen(UPSTREAM + "/api/health", timeout=1) as response:
                if response.status == 200:
                    return True
        except OSError:
            time.sleep(0.5)
    return False


def main():
    binary = find_cloudflared()
    if not binary:
        print("[ERRO] cloudflared não encontrado.", flush=True)
        return 1
    print("Aguardando o ImageX na porta 8100...", flush=True)
    if not wait_for_imagex():
        print("[ERRO] Abra start_server.bat primeiro.", flush=True)
        return 1

    gate = MobileGate()
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(
        gate, lifespan="off", access_log=False, proxy_headers=False, log_level="warning",
    ))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
    thread.start()
    deadline = time.monotonic() + 5
    while not server.started and thread.is_alive() and time.monotonic() < deadline:
        time.sleep(0.025)
    if not server.started:
        listener.close()
        print("[ERRO] O acesso local do túnel não abriu.", flush=True)
        return 1

    child = None
    try:
        env = {k: v for k, v in os.environ.items()
               if k.upper() not in {"TUNNEL_TOKEN", "TUNNEL_TOKEN_FILE", "TUNNEL_URL", "TUNNEL_LOGFILE"}}
        child = subprocess.Popen(
            [binary, "tunnel", "--url", f"http://127.0.0.1:{port}"],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, encoding="utf-8", errors="replace", env=env,
        )
        lines = queue.Queue()

        def read_lines():
            for line in child.stdout:
                lines.put(line.rstrip())
            lines.put(None)

        threading.Thread(target=read_lines, daemon=True).start()
        deadline = time.monotonic() + 60
        public_url = None
        registered = False
        while time.monotonic() < deadline and child.poll() is None:
            try:
                line = lines.get(timeout=0.25)
            except queue.Empty:
                continue
            if line is None:
                break
            match = URL_RE.search(line)
            if match:
                public_url = match.group()
            elif " ERR " in line:
                print(line, flush=True)
            registered |= "Registered tunnel connection" in line
            if public_url and registered:
                break

        if not public_url or not registered:
            print("[ERRO] O Cloudflare não confirmou a conexão.", flush=True)
            return 1

        link = f"{public_url}/abrir/{gate.link_key}"
        ready = False
        with httpx.Client(timeout=3, trust_env=False) as check:
            for _ in range(12):
                try:
                    denied = check.get(public_url + "/api/health")
                    entry = check.get(link)
                    if denied.status_code == 403 and entry.status_code == 200:
                        health = check.get(public_url + "/api/health")
                        home = check.get(public_url + "/")
                        if health.status_code == 200 and home.status_code == 200 and "IMAGEX" in home.text.upper():
                            ready = True
                            break
                except httpx.HTTPError:
                    pass
                check.cookies.clear()
                time.sleep(0.5)
        if not ready:
            print("[ERRO] Não foi possível confirmar o link pela internet.", flush=True)
            return 1
        print("\nLink para abrir a Timeline no celular (sem senha ou código):", flush=True)
        print(link, flush=True)
        print("\nNão compartilhe o link. Ctrl+C ou fechar a janela desliga o túnel.", flush=True)
        return child.wait()
    except KeyboardInterrupt:
        return 0
    except OSError as error:
        print(f"[ERRO] {error}", flush=True)
        return 1
    finally:
        if child is not None and child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=5)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        server.should_exit = True
        thread.join(timeout=3)
        listener.close()


if __name__ == "__main__":
    sys.exit(main())
