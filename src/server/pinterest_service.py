"""Unified Pinterest extraction and session management engine for IMAGEX.

Serves as the single core backend module for:
- Media Extractor (single pin, video MP4/HLS, animated GIF, original image, Story/Idea Pin, Carousel, board, profile, search)
- Multi Album Extractor (profile board/section discovery and full-quality album extraction)
- Web Video Extractor (video and animated GIF extraction from pins, boards, profiles, or search)
- Profile Hub (full profile metadata, boards as albums, categorized pins, cursor pagination)
"""

from __future__ import annotations

import asyncio
import html
import ipaddress
import json
import logging
import re
import threading
import time
import xml.etree.ElementTree as ET
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable
from urllib.parse import parse_qs, unquote, urlencode, urljoin, urlparse, urlunparse

import httpx

try:
    from curl_cffi import requests as curl_requests  # type: ignore[import-not-found]

    HAS_CURL_CFFI = True
except Exception:  # pragma: no cover - optional dependency
    curl_requests = None
    HAS_CURL_CFFI = False

try:
    import yt_dlp  # type: ignore[import-not-found]

    HAS_YT_DLP = True
except Exception:  # pragma: no cover - optional dependency
    yt_dlp = None
    HAS_YT_DLP = False

logger = logging.getLogger("imagex.pinterest_service")

DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)
DEFAULT_APP_VERSION = "a5d3b4c"
DEFAULT_TIMEOUT = 20.0
MAX_REDIRECT_HOPS = 6

SYNCED_COOKIE_DOMAINS: tuple[str, ...] = (
    ".pinterest.com",
    "pinterest.com",
    "www.pinterest.com",
    "br.pinterest.com",
    "pinimg.com",
    "pin.it",
)

PINTEREST_COUNTRY_TLDS: tuple[str, ...] = (
    "com", "br", "co.uk", "uk", "de", "fr", "jp", "ca", "com.mx", "mx",
    "com.au", "au", "com.br", "es", "it", "pt", "at", "ch", "ie", "nz",
    "ph", "se", "cl", "dk", "co.kr", "kr", "ru", "tw", "nl", "pl", "in",
    "ar", "co",
)
_PINTEREST_LOCALE_SEGMENTS = frozenset({"br", "pt", "es", "en", "fr", "de", "it", "jp", "uk", "au", "ca", "mx", "in"})

_PINTEREST_HOST_RE = re.compile(
    r"^(?:[a-z0-9-]+\.)*pinterest\.(?:"
    + "|".join(re.escape(tld) for tld in PINTEREST_COUNTRY_TLDS)
    + r")$",
    re.IGNORECASE,
)
_PINIMG_HOST_RE = re.compile(r"^(?:[a-z0-9-]+\.)*pinimg\.com$", re.IGNORECASE)
_SHORTLINK_HOSTS = frozenset({"pin.it", "www.pin.it"})

_PIN_ID_FROM_PATH_RE = re.compile(r"/(?:pin|pins)/(?:[^/]*?--)?(\d+)(?:/|$)", re.IGNORECASE)
_PINIMG_PATH_SIZE_RE = re.compile(
    r"^/(?:originals_[^/]+|thumbnails|\d+x(?:\d+)?(?:_[A-Za-z0-9]+)?|600x315|1200x|736x|564x|474x|236x|170x)(/.*)$",
    re.IGNORECASE,
)
_TRACKING_QUERY_PARAMS = frozenset({
    "invite_code", "sfo", "sender", "mt", "nic_v1", "nic_v2", "nic_v3",
    "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
    "fbclid", "gclid", "epik", "pp", "rs", "x",
})
_RESERVED_ROOT_SEGMENTS = frozenset({
    "pin", "pins", "search", "ideas", "today", "explore", "login", "logout",
    "signup", "settings", "business", "resource", "about", "categories",
    "topics", "videos", "watch", "shop", "shopping", "news_hub", "password",
    "oauth", "convert", "url_shortener", "_",
})
_PROFILE_TAB_SEGMENTS = frozenset({
    "_saved", "_created", "_tools", "_pins", "_gifs",
    "pins", "boards", "followers", "following", "activity", "tries",
})
_AUTH_WALL_MARKERS = (
    "this account is private",
    "you need to log in",
    "login_required",
    "authentication required",
    "sign in to see more",
    "log in to see more",
    "private_board",
    "private_user",
)


class PinterestExtractionError(RuntimeError):
    """Raised when Pinterest data cannot be extracted."""

    def __init__(self, message: str, status_code: int | None = None, url: str = "") -> None:
        super().__init__(message)
        self.status_code = status_code
        self.url = url


class PinterestAuthRequiredError(PinterestExtractionError):
    """Raised when Pinterest requires an authenticated user session."""

    def __init__(
        self,
        message: str = "O Pinterest exigiu login para acessar este conteúdo. Conecte sua conta Pinterest para continuar.",
        status_code: int | None = 401,
        url: str = "",
        reason: str = "login_wall",
    ) -> None:
        super().__init__(message, status_code=status_code, url=url)
        self.reason = reason


@dataclass(slots=True)
class PinterestUrlInfo:
    """Normalized representation of a Pinterest URL."""

    raw_url: str
    canonical_url: str
    kind: str  # pin | board | section | profile | search | direct_media | shortlink | unknown
    host: str
    pin_id: str = ""
    username: str = ""
    board_slug: str = ""
    section_slug: str = ""
    query: str = ""
    profile_tab: str = ""
    media_ext: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    def get(self, key: str, default: Any = None) -> Any:
        return getattr(self, key, default)


def _is_safe_pinterest_host(host: str) -> bool:
    """Validate that a hostname is an allowed Pinterest/Pinimg/pin.it host (SSRF guard)."""
    clean = (host or "").strip().lower().rstrip(".")
    if not clean:
        return False
    try:
        ipaddress.ip_address(clean.strip("[]"))
        return False
    except ValueError:
        pass
    if clean in _SHORTLINK_HOSTS:
        return True
    if _PINTEREST_HOST_RE.match(clean):
        return True
    if _PINIMG_HOST_RE.match(clean):
        return True
    return False


def _validate_ssrf_url(url: str) -> Any:
    """Parse and validate a URL against Pinterest SSRF allowlist."""
    parsed = urlparse((url or "").strip())
    if parsed.scheme not in ("http", "https"):
        raise PinterestExtractionError(f"Esquema de URL não permitido: {parsed.scheme or 'vazio'}", url=url)
    if parsed.username or parsed.password:
        raise PinterestExtractionError("Credenciais embutidas na URL não são permitidas.", url=url)
    hostname = parsed.hostname or ""
    if not _is_safe_pinterest_host(hostname):
        raise PinterestExtractionError(f"Host bloqueado pela política SSRF do Pinterest: {hostname}", url=url)
    return parsed


def is_pinterest_url(url: str) -> bool:
    """Return True if the URL belongs to any supported Pinterest domain, pin.it, or pinimg CDN."""
    if not url or not isinstance(url, str):
        return False
    candidate = url.strip()
    if not candidate:
        return False
    if "://" not in candidate and re.match(
        r"^(?:[a-z0-9-]+\.)*(?:pinterest\.|pinimg\.com|pin\.it)", candidate, re.I
    ):
        candidate = f"https://{candidate}"
    try:
        parsed = urlparse(candidate)
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    return _is_safe_pinterest_host(parsed.hostname or "")


def _clean_query_string(query: str, keep_keys: set[str] | None = None) -> str:
    if not query:
        return ""
    pairs = parse_qs(query, keep_blank_values=False)
    cleaned: dict[str, list[str]] = {}
    for k, v in pairs.items():
        kl = k.lower()
        if keep_keys is not None:
            if kl in keep_keys:
                cleaned[k] = v
        elif kl not in _TRACKING_QUERY_PARAMS:
            cleaned[k] = v
    return urlencode(cleaned, doseq=True)


def upgrade_pinimg_to_original(url: str) -> str:
    """Deterministically upgrade pinimg thumbnail/sized URLs to /originals/."""
    if not url or not isinstance(url, str):
        return ""
    clean = url.strip()
    if not clean:
        return ""
    if clean.startswith("//"):
        clean = f"https:{clean}"
    try:
        parsed = urlparse(clean)
    except ValueError:
        return clean
    host = (parsed.hostname or "").lower()
    if host.endswith("pinimg.com") and host.startswith("i."):
        m = _PINIMG_PATH_SIZE_RE.match(parsed.path or "")
        if m:
            return urlunparse((parsed.scheme or "https", parsed.netloc, f"/originals{m.group(1)}", "", "", ""))
    return clean


def parse_pinterest_url(url: str) -> PinterestUrlInfo:
    """Classify and normalize any Pinterest URL into a structured PinterestUrlInfo."""
    raw = (url or "").strip()
    if raw and "://" not in raw and is_pinterest_url(raw):
        raw = f"https://{raw}"
    parsed = _validate_ssrf_url(raw)
    host = (parsed.hostname or "").lower()
    path = parsed.path or "/"
    segments = [unquote(seg).strip() for seg in path.split("/") if seg.strip()]

    if host in _SHORTLINK_HOSTS:
        slug = segments[0] if segments else ""
        canonical = f"https://pin.it/{slug}" if slug else "https://pin.it/"
        return PinterestUrlInfo(raw_url=raw, canonical_url=canonical, kind="shortlink", host=host)

    if _PINIMG_HOST_RE.match(host):
        ext = Path(path).suffix.lower().lstrip(".")
        canonical = upgrade_pinimg_to_original(urlunparse(("https", host, path, "", "", "")))
        return PinterestUrlInfo(
            raw_url=raw, canonical_url=canonical, kind="direct_media", host=host, media_ext=ext
        )

    pin_match = _PIN_ID_FROM_PATH_RE.search(path)
    if pin_match and not (len(segments) >= 2 and segments[1].lower() == "create"):
        pin_id = pin_match.group(1)
        return PinterestUrlInfo(
            raw_url=raw,
            canonical_url=f"https://www.pinterest.com/pin/{pin_id}/",
            kind="pin",
            host=host,
            pin_id=pin_id,
        )

    if segments and segments[0].lower() == "search":
        qs = parse_qs(parsed.query)
        q_val = (qs.get("q") or [""])[0].strip()
        scope = segments[1].lower() if len(segments) >= 2 else "pins"
        clean_q = _clean_query_string(parsed.query, keep_keys={"q"})
        canonical = f"https://www.pinterest.com/search/{scope}/"
        if clean_q:
            canonical = f"{canonical}?{clean_q}"
        return PinterestUrlInfo(
            raw_url=raw, canonical_url=canonical, kind="search", host=host, query=q_val
        )

    if segments and segments[0].lower() in _PINTEREST_LOCALE_SEGMENTS:
        segments = segments[1:]
        if not segments:
            return PinterestUrlInfo(raw_url=raw, canonical_url="https://www.pinterest.com/", kind="unknown", host=host)

    if segments and segments[0].lower() not in _RESERVED_ROOT_SEGMENTS:
        username = segments[0].lstrip("@")
        if len(segments) == 1:
            return PinterestUrlInfo(
                raw_url=raw,
                canonical_url=f"https://www.pinterest.com/{username}/",
                kind="profile",
                host=host,
                username=username,
            )
        second = segments[1]
        if second.lower() in _PROFILE_TAB_SEGMENTS:
            return PinterestUrlInfo(
                raw_url=raw,
                canonical_url=f"https://www.pinterest.com/{username}/{second}/",
                kind="profile",
                host=host,
                username=username,
                profile_tab=second.lower(),
            )
        if len(segments) == 2:
            return PinterestUrlInfo(
                raw_url=raw,
                canonical_url=f"https://www.pinterest.com/{username}/{second}/",
                kind="board",
                host=host,
                username=username,
                board_slug=second,
            )
        section = segments[2]
        return PinterestUrlInfo(
            raw_url=raw,
            canonical_url=f"https://www.pinterest.com/{username}/{second}/{section}/",
            kind="section",
            host=host,
            username=username,
            board_slug=second,
            section_slug=section,
        )

    clean_q = _clean_query_string(parsed.query)
    canonical = urlunparse(("https", "www.pinterest.com", path, "", clean_q, ""))
    return PinterestUrlInfo(raw_url=raw, canonical_url=canonical, kind="unknown", host=host)


def _build_default_headers(referer: str = "https://www.pinterest.com/") -> dict[str, str]:
    return {
        "User-Agent": DEFAULT_USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
        "Referer": referer,
    }


def _http_request_raw(
    url: str,
    *,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    cookies: dict[str, str] | None = None,
    params: dict[str, Any] | None = None,
    timeout: float = DEFAULT_TIMEOUT,
    follow_redirects: bool = True,
) -> tuple[int, dict[str, str], str, str, dict[str, str]]:
    """Execute HTTP request using curl_cffi (Chrome TLS impersonation) with httpx fallback."""
    _validate_ssrf_url(url)
    req_headers = _build_default_headers()
    if headers:
        req_headers.update(headers)

    if HAS_CURL_CFFI and curl_requests is not None:
        try:
            with curl_requests.Session(impersonate="chrome") as sess:
                resp = sess.request(
                    method=method,
                    url=url,
                    headers=req_headers,
                    cookies=cookies or None,
                    params=params,
                    timeout=timeout,
                    allow_redirects=follow_redirects,
                )
                resp_headers = {k.lower(): v for k, v in resp.headers.items()}
                resp_cookies = dict(resp.cookies.items()) if hasattr(resp, "cookies") else {}
                return int(resp.status_code), resp_headers, resp.text, str(resp.url), resp_cookies
        except Exception as exc:
            logger.debug("curl_cffi request failed for %s (%s); falling back to httpx", url, exc)

    with httpx.Client(timeout=timeout, follow_redirects=follow_redirects, headers=req_headers) as client:
        resp = client.request(method=method, url=url, cookies=cookies or None, params=params)
        resp_headers = {k.lower(): v for k, v in resp.headers.items()}
        resp_cookies = dict(resp.cookies.items())
        return int(resp.status_code), resp_headers, resp.text, str(resp.url), resp_cookies


def resolve_shortlink(url: str, session_mgr: PinterestSessionManager | None = None) -> str:
    """Resolve pin.it/<slug> redirects safely with SSRF validation on every hop."""
    current = (url or "").strip()
    if not current:
        return ""
    if "://" not in current:
        current = f"https://{current}"
    _validate_ssrf_url(current)

    cookies = session_mgr.get_cookies_dict() if session_mgr else {}
    for _ in range(MAX_REDIRECT_HOPS):
        status, resp_headers, _, _, _ = _http_request_raw(
            current,
            method="GET",
            headers=_build_default_headers(),
            cookies=cookies,
            timeout=12.0,
            follow_redirects=False,
        )
        location = resp_headers.get("location", "").strip()
        if status in (301, 302, 303, 307, 308) and location:
            next_url = urljoin(current, location)
            _validate_ssrf_url(next_url)
            current = next_url
            info = parse_pinterest_url(current)
            if info.kind in ("pin", "board", "section", "profile", "direct_media"):
                return info.canonical_url
            continue
        break

    return parse_pinterest_url(current).canonical_url


class PinterestSessionManager:
    """Manages persistent Pinterest user sessions, domain cookies, Netscape export, and Playwright login."""

    def __init__(self, data_dir: Path | str | None = None) -> None:
        self.data_dir = Path(data_dir) if data_dir is not None else Path("data")
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.session_file = self.data_dir / "pinterest_session.json"
        self.netscape_cookie_file = self.data_dir / "pinterest_cookies.txt"
        self.browser_profile_dir = self.data_dir / "pinterest-browser"
        self._lock = threading.RLock()
        self._cookies_list: list[dict[str, Any]] = []
        self._cookies_map: dict[str, str] = {}
        self._username: str = ""
        self._updated_at: str = ""
        self._load()

    def _load(self) -> None:
        with self._lock:
            if not self.session_file.exists():
                return
            try:
                payload = json.loads(self.session_file.read_text(encoding="utf-8"))
                self._cookies_list = list(payload.get("cookies") or [])
                self._username = str(payload.get("username") or "")
                self._updated_at = str(payload.get("updated_at") or "")
                self._rebuild_map()
                if self._cookies_list and not self.netscape_cookie_file.exists():
                    self._write_netscape_file()
            except Exception as exc:
                logger.warning("Failed to load Pinterest session file %s: %s", self.session_file, exc)

    def _rebuild_map(self) -> None:
        flat: dict[str, str] = {}
        for item in self._cookies_list:
            name = str(item.get("name") or "").strip()
            value = str(item.get("value") or "").strip()
            if name and value:
                flat[name] = value
        self._cookies_map = flat

    def _save(self) -> None:
        with self._lock:
            self.data_dir.mkdir(parents=True, exist_ok=True)
            self._updated_at = datetime.now(timezone.utc).isoformat()
            payload = {
                "username": self._username,
                "updated_at": self._updated_at,
                "cookies": self._cookies_list,
            }
            self.session_file.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
            self._write_netscape_file()

    def _write_netscape_file(self) -> None:
        lines = ["# Netscape HTTP Cookie File", "# Generated by IMAGEX PinterestSessionManager"]
        default_exp = int(time.time()) + 86400 * 180
        for item in self._cookies_list:
            name = str(item.get("name") or "").strip()
            value = str(item.get("value") or "").strip()
            if not name or not value:
                continue
            domain = str(item.get("domain") or ".pinterest.com").strip() or ".pinterest.com"
            if not domain.startswith(".") and "pinterest." in domain:
                domain = f".{domain.lstrip('.')}"
            include_sub = "TRUE" if domain.startswith(".") else "FALSE"
            path = str(item.get("path") or "/")
            secure = "TRUE" if item.get("secure", True) else "FALSE"
            expires = int(item.get("expires") or item.get("expirationDate") or default_exp)
            if expires <= 0:
                expires = default_exp
            lines.append(f"{domain}\t{include_sub}\t{path}\t{secure}\t{expires}\t{name}\t{value}")
        self.netscape_cookie_file.write_text("\n".join(lines) + "\n", encoding="utf-8")

    def get_cookies_dict(self) -> dict[str, str]:
        with self._lock:
            return dict(self._cookies_map)

    def get_cookie_header(self) -> str:
        with self._lock:
            if not self._cookies_map:
                return ""
            return "; ".join(f"{k}={v}" for k, v in self._cookies_map.items())

    def get_netscape_cookie_file(self) -> str | None:
        with self._lock:
            if not self._cookies_list:
                return None
            if not self.netscape_cookie_file.exists():
                self._write_netscape_file()
            return str(self.netscape_cookie_file)

    def has_authenticated_session(self) -> bool:
        with self._lock:
            has_sess = bool(self._cookies_map.get("_pinterest_sess"))
            auth_flag = str(self._cookies_map.get("_auth") or "")
            return has_sess and (auth_flag in ("", "1", "true", "True") or len(self._cookies_map) >= 2)

    def get_session_status(self) -> dict[str, Any]:
        with self._lock:
            has_sess = bool(self._cookies_map.get("_pinterest_sess"))
            has_csrf = bool(self._cookies_map.get("csrftoken"))
            auth_flag = str(self._cookies_map.get("_auth") or "")
            authenticated = has_sess and (auth_flag != "0")
            return {
                "authenticated": authenticated,
                "username": self._username or None,
                "cookie_count": len(self._cookies_map),
                "updated_at": self._updated_at or None,
                "has_sess_cookie": has_sess,
                "has_csrf_cookie": has_csrf,
            }

    def set_cookies(self, cookies_list: list[dict[str, Any]], username: str = "") -> dict[str, Any]:
        normalized: list[dict[str, Any]] = []
        seen: set[str] = set()
        for item in cookies_list:
            name = str(item.get("name") or "").strip()
            value = str(item.get("value") or "").strip()
            if not name or not value:
                continue
            domain = str(item.get("domain") or ".pinterest.com").strip()
            if "pinterest" not in domain.lower():
                continue
            if name in seen:
                continue
            seen.add(name)
            normalized.append({
                "name": name,
                "value": value,
                "domain": domain,
                "path": str(item.get("path") or "/"),
                "secure": bool(item.get("secure", True)),
                "expires": int(item.get("expires") or item.get("expirationDate") or 0),
            })
        if not normalized:
            raise PinterestExtractionError("Nenhum cookie válido do Pinterest encontrado.")
        with self._lock:
            self._cookies_list = normalized
            if username:
                self._username = username.strip().lstrip("@")
            self._rebuild_map()
            self._save()
            return self.get_session_status()

    def import_cookies(self, raw_cookies: str, username: str = "") -> dict[str, Any]:
        """Import cookies from Cookie header string, JSON cookie array, or Netscape cookies.txt."""
        text = (raw_cookies or "").strip()
        if not text:
            raise PinterestExtractionError("Nenhum cookie fornecido para importação.")

        parsed_list: list[dict[str, Any]] = []
        if text.startswith("[") or text.startswith("{"):
            try:
                loaded = json.loads(text)
                if isinstance(loaded, dict):
                    if isinstance(loaded.get("cookies"), list):
                        loaded = loaded["cookies"]
                    else:
                        loaded = [{"name": k, "value": str(v), "domain": ".pinterest.com"} for k, v in loaded.items()]
                if isinstance(loaded, list):
                    for row in loaded:
                        if isinstance(row, dict) and row.get("name") and row.get("value") is not None:
                            dom = str(row.get("domain") or ".pinterest.com")
                            if "pinterest" in dom.lower():
                                parsed_list.append({
                                    "name": str(row["name"]).strip(),
                                    "value": str(row["value"]).strip(),
                                    "domain": dom,
                                    "path": str(row.get("path") or "/"),
                                    "secure": bool(row.get("secure", True)),
                                    "expires": int(row.get("expires") or row.get("expirationDate") or 0),
                                })
            except json.JSONDecodeError:
                pass

        if not parsed_list and "\t" in text:
            for line in text.splitlines():
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                parts = stripped.split("\t")
                if len(parts) >= 7:
                    dom, _flag, path, secure, exp, name, val = parts[:7]
                    if "pinterest" in dom.lower():
                        parsed_list.append({
                            "name": name.strip(),
                            "value": val.strip(),
                            "domain": dom.strip(),
                            "path": path.strip() or "/",
                            "secure": secure.upper() == "TRUE",
                            "expires": int(exp) if exp.isdigit() else 0,
                        })

        if not parsed_list:
            raw_line = text
            if raw_line.lower().startswith("cookie:"):
                raw_line = raw_line.split(":", 1)[1].strip()
            for part in raw_line.split(";"):
                if "=" not in part:
                    continue
                k, v = part.split("=", 1)
                k = k.strip()
                v = v.strip()
                if k and v:
                    parsed_list.append({
                        "name": k,
                        "value": v,
                        "domain": ".pinterest.com",
                        "path": "/",
                        "secure": True,
                        "expires": 0,
                    })

        return self.set_cookies(parsed_list, username=username)

    def clear_session(self) -> dict[str, Any]:
        with self._lock:
            self._cookies_list = []
            self._cookies_map = {}
            self._username = ""
            self._updated_at = ""
            for p in (self.session_file, self.netscape_cookie_file):
                try:
                    if p.exists():
                        p.unlink()
                except OSError:
                    pass
            return self.get_session_status()

    def open_interactive_login(self, timeout_seconds: int = 180) -> dict[str, Any]:
        """Launch a headful persistent Chromium window for user Pinterest login and capture cookies."""
        try:
            from playwright.sync_api import sync_playwright  # type: ignore[import-not-found]
        except Exception as exc:
            raise PinterestExtractionError(
                "Playwright não está disponível para abrir a janela de login do Pinterest."
            ) from exc

        self.browser_profile_dir.mkdir(parents=True, exist_ok=True)
        deadline = time.time() + max(30, int(timeout_seconds))
        captured_cookies: list[dict[str, Any]] = []
        detected_username = ""

        with sync_playwright() as pw:
            context = pw.chromium.launch_persistent_context(
                user_data_dir=str(self.browser_profile_dir),
                headless=False,
                viewport={"width": 1180, "height": 820},
                args=["--disable-blink-features=AutomationControlled"],
            )
            try:
                page = context.pages[0] if context.pages else context.new_page()
                page.goto("https://www.pinterest.com/login/", wait_until="domcontentloaded", timeout=30000)

                while time.time() < deadline:
                    if page.is_closed():
                        break
                    all_cookies = context.cookies(["https://www.pinterest.com", "https://br.pinterest.com"])
                    by_name = {c["name"]: c["value"] for c in all_cookies if "pinterest" in (c.get("domain") or "")}
                    auth_ok = bool(by_name.get("_pinterest_sess")) and str(by_name.get("_auth") or "") == "1"
                    current_url = (page.url or "").lower()
                    if auth_ok and "/login" not in current_url:
                        captured_cookies = all_cookies
                        try:
                            detected_username = (
                                page.evaluate(
                                    """() => {
                                        const el = document.querySelector('div[data-test-id="header-profile"] a[href]');
                                        if (!el) return '';
                                        const m = (el.getAttribute('href') || '').match(/^\\/([^\\/]+)\\/?/);
                                        return m ? m[1] : '';
                                    }"""
                                )
                                or ""
                            )
                        except Exception:
                            detected_username = ""
                        break
                    page.wait_for_timeout(1000)
            finally:
                try:
                    context.close()
                except Exception:
                    pass

        if not captured_cookies:
            raise PinterestExtractionError(
                "Login no Pinterest não foi concluído antes do fechamento da janela ou tempo limite."
            )
        return self.set_cookies(captured_cookies, username=detected_username)


_SESSION_MANAGERS: dict[str, PinterestSessionManager] = {}
_SESSION_MGR_LOCK = threading.Lock()


def get_pinterest_session_manager(data_dir: Path | str | None = None) -> PinterestSessionManager:
    key = str(Path(data_dir).resolve()) if data_dir is not None else str(Path("data").resolve())
    with _SESSION_MGR_LOCK:
        mgr = _SESSION_MANAGERS.get(key)
        if mgr is None:
            mgr = PinterestSessionManager(Path(key))
            _SESSION_MANAGERS[key] = mgr
        return mgr


def _pick_best_video_variants(video_list: dict[str, Any]) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    if not isinstance(video_list, dict):
        return None, None
    mp4_candidates: list[tuple[int, int, dict[str, Any]]] = []
    hls_candidates: list[tuple[int, int, dict[str, Any]]] = []
    for key, entry in video_list.items():
        if not isinstance(entry, dict):
            continue
        url = str(entry.get("url") or "").strip()
        if not url:
            continue
        w = int(entry.get("width") or 0)
        h = int(entry.get("height") or 0)
        area = w * h
        dur = int(entry.get("duration") or 0)
        norm = {
            "key": key,
            "url": url,
            "width": w,
            "height": h,
            "duration_ms": dur,
            "thumbnail": str(entry.get("thumbnail") or ""),
            "is_hls": ".m3u8" in url.lower() or "hls" in key.lower(),
        }
        if norm["is_hls"]:
            hls_prio = 3 if "HLSV4" in key.upper() else (2 if "HLSV3_WEB" in key.upper() else 1)
            hls_candidates.append((area, hls_prio, norm))
        elif ".mp4" in url.lower() or "720p" in key.lower() or "exp" in key.lower():
            mp4_prio = 2 if "EXP" in key.upper() or "1080" in key.upper() else 1
            mp4_candidates.append((area, mp4_prio, norm))
        else:
            mp4_candidates.append((area, 0, norm))
    mp4_candidates.sort(key=lambda t: (t[0], t[1]), reverse=True)
    hls_candidates.sort(key=lambda t: (t[0], t[1]), reverse=True)
    return (mp4_candidates[0][2] if mp4_candidates else None, hls_candidates[0][2] if hls_candidates else None)


def _extract_orig_image_from_images_dict(images: Any) -> tuple[str, int, int, str]:
    if not isinstance(images, dict):
        return "", 0, 0, ""
    orig = images.get("orig") or images.get("originals")
    thumb = images.get("736x") or images.get("564x") or images.get("474x") or images.get("236x") or orig
    if isinstance(orig, dict) and orig.get("url"):
        orig_url = upgrade_pinimg_to_original(str(orig["url"]))
        w = int(orig.get("width") or 0)
        h = int(orig.get("height") or 0)
        thumb_url = str(thumb.get("url")) if isinstance(thumb, dict) and thumb.get("url") else orig_url
        return orig_url, w, h, thumb_url
    best_entry: dict[str, Any] | None = None
    best_area = -1
    for entry in images.values():
        if isinstance(entry, dict) and entry.get("url"):
            area = int(entry.get("width") or 0) * int(entry.get("height") or 0)
            if area >= best_area:
                best_area = area
                best_entry = entry
    if best_entry:
        raw_url = str(best_entry["url"])
        return upgrade_pinimg_to_original(raw_url), int(best_entry.get("width") or 0), int(best_entry.get("height") or 0), raw_url
    return "", 0, 0, ""


def _normalize_duration_seconds(raw_duration: Any) -> float:
    try:
        val = float(raw_duration or 0.0)
    except (TypeError, ValueError):
        return 0.0
    if val <= 0:
        return 0.0
    return round(val / 1000.0, 2) if val > 600 else round(val, 2)


def extract_pin_media_items(pin: dict[str, Any], fallback_url: str = "") -> list[dict[str, Any]]:
    """Extract all original-quality media items (video, gif, image, story pages, carousel slots) from a pin JSON."""
    if not isinstance(pin, dict):
        return []
    pin_id = str(pin.get("id") or pin.get("pin_id") or "").strip()
    pin_url = f"https://www.pinterest.com/pin/{pin_id}/" if pin_id else fallback_url
    title = str(pin.get("title") or pin.get("grid_title") or pin.get("closeup_unified_description") or pin.get("description") or "").strip()
    if not title:
        title = f"Pinterest Pin {pin_id}" if pin_id else "Pinterest Pin"
    title = title[:180]
    pinner = pin.get("pinner") if isinstance(pin.get("pinner"), dict) else {}
    author = str(pinner.get("full_name") or pinner.get("username") or "").strip()
    author_username = str(pinner.get("username") or "").strip()
    created_at = str(pin.get("created_at") or "").strip()
    orig_img, img_w, img_h, thumb_url = _extract_orig_image_from_images_dict(pin.get("images"))
    items: list[dict[str, Any]] = []

    story = pin.get("story_pin_data")
    if isinstance(story, dict) and isinstance(story.get("pages"), list) and story["pages"]:
        page_idx = 0
        for page in story["pages"]:
            if not isinstance(page, dict):
                continue
            page_img_dict = page.get("image") if isinstance(page.get("image"), dict) else {}
            p_orig, p_w, p_h, p_thumb = _extract_orig_image_from_images_dict(
                page_img_dict.get("images") if isinstance(page_img_dict.get("images"), dict) else page_img_dict
            )
            blocks = page.get("blocks") if isinstance(page.get("blocks"), list) else []
            found_block_media = False
            for block in blocks:
                if not isinstance(block, dict):
                    continue
                b_type = str(block.get("block_type") or block.get("type") or "").lower()
                if "paragraph" in b_type or "sticker" in b_type:
                    continue
                video_obj = block.get("video") if isinstance(block.get("video"), dict) else None
                if video_obj and isinstance(video_obj.get("video_list"), dict):
                    best_mp4, best_hls = _pick_best_video_variants(video_obj["video_list"])
                    chosen = best_mp4 or best_hls
                    if chosen:
                        if best_hls and best_mp4 and (best_hls["width"] * best_hls["height"]) > (best_mp4["width"] * best_mp4["height"]):
                            chosen = best_hls
                        page_idx += 1
                        found_block_media = True
                        dur_s = _normalize_duration_seconds(chosen.get("duration_ms"))
                        items.append({
                            "id": f"{pin_id}_p{page_idx}" if pin_id else f"story_{page_idx}",
                            "pin_id": pin_id, "pin_url": pin_url, "url": pin_url,
                            "title": f"{title} (Parte {page_idx})" if len(story["pages"]) > 1 else title,
                            "media_type": "video", "is_video": True, "is_animated": True, "is_gif": False,
                            "is_hls": bool(chosen.get("is_hls")), "original_url": chosen["url"],
                            "video_url": chosen["url"], "video_stream_url": chosen["url"],
                            "video_mp4_url": best_mp4["url"] if best_mp4 else None,
                            "video_hls_url": best_hls["url"] if best_hls else None,
                            "thumbnail_url": chosen.get("thumbnail") or p_thumb or thumb_url or p_orig or orig_img,
                            "poster_url": chosen.get("thumbnail") or p_orig or orig_img,
                            "width": chosen.get("width") or p_w or img_w,
                            "height": chosen.get("height") or p_h or img_h,
                            "duration_seconds": dur_s,
                            "format": "m3u8" if chosen.get("is_hls") else "mp4",
                            "author": author, "author_username": author_username, "created_at": created_at,
                        })
            if not found_block_media and p_orig:
                page_idx += 1
                is_gif = p_orig.lower().split("?")[0].endswith(".gif")
                ext = Path(urlparse(p_orig).path).suffix.lower().lstrip(".") or ("gif" if is_gif else "jpg")
                items.append({
                    "id": f"{pin_id}_p{page_idx}" if pin_id else f"story_{page_idx}",
                    "pin_id": pin_id, "pin_url": pin_url, "url": pin_url,
                    "title": f"{title} (Parte {page_idx})" if len(story["pages"]) > 1 else title,
                    "media_type": "gif" if is_gif else "image", "is_video": False, "is_animated": is_gif,
                    "is_gif": is_gif, "is_hls": False, "original_url": p_orig, "image_url": p_orig,
                    "thumbnail_url": p_thumb or p_orig, "width": p_w or img_w, "height": p_h or img_h,
                    "format": ext, "author": author, "author_username": author_username, "created_at": created_at,
                })
        if items:
            return items

    carousel = pin.get("carousel_data")
    if isinstance(carousel, dict) and isinstance(carousel.get("carousel_slots"), list) and carousel["carousel_slots"]:
        for slot_idx, slot in enumerate(carousel["carousel_slots"], start=1):
            if not isinstance(slot, dict):
                continue
            s_orig, s_w, s_h, s_thumb = _extract_orig_image_from_images_dict(slot.get("images"))
            if not s_orig:
                continue
            is_gif = s_orig.lower().split("?")[0].endswith(".gif")
            ext = Path(urlparse(s_orig).path).suffix.lower().lstrip(".") or ("gif" if is_gif else "jpg")
            items.append({
                "id": f"{pin_id}_s{slot_idx}" if pin_id else f"slot_{slot_idx}",
                "pin_id": pin_id, "pin_url": pin_url, "url": pin_url,
                "title": str(slot.get("title") or f"{title} ({slot_idx})").strip()[:180],
                "media_type": "gif" if is_gif else "image", "is_video": False, "is_animated": is_gif,
                "is_gif": is_gif, "is_hls": False, "original_url": s_orig, "image_url": s_orig,
                "thumbnail_url": s_thumb or s_orig, "width": s_w or img_w, "height": s_h or img_h,
                "format": ext, "author": author, "author_username": author_username, "created_at": created_at,
            })
        if items:
            return items

    videos_obj = pin.get("videos")
    video_list = videos_obj.get("video_list") if isinstance(videos_obj, dict) else None
    is_orig_gif = orig_img.lower().split("?")[0].endswith(".gif")

    if isinstance(video_list, dict) and video_list:
        best_mp4, best_hls = _pick_best_video_variants(video_list)
        chosen = best_mp4 or best_hls
        if best_hls and best_mp4 and (best_hls["width"] * best_hls["height"]) > (best_mp4["width"] * best_mp4["height"]):
            chosen = best_hls
        if chosen:
            dur_s = _normalize_duration_seconds(chosen.get("duration_ms"))
            is_gif_pin = is_orig_gif or bool(pin.get("is_gif"))
            items.append({
                "id": pin_id or "pin_video", "pin_id": pin_id, "pin_url": pin_url, "url": pin_url,
                "title": title, "media_type": "gif" if is_gif_pin else "video",
                "is_video": not is_gif_pin, "is_animated": True, "is_gif": is_gif_pin,
                "is_hls": bool(chosen.get("is_hls")),
                "original_url": orig_img if is_orig_gif else chosen["url"],
                "image_url": orig_img or chosen.get("thumbnail") or thumb_url,
                "video_url": chosen["url"], "video_stream_url": chosen["url"],
                "video_mp4_url": best_mp4["url"] if best_mp4 else None,
                "video_hls_url": best_hls["url"] if best_hls else None,
                "thumbnail_url": chosen.get("thumbnail") or thumb_url or orig_img,
                "poster_url": chosen.get("thumbnail") or orig_img or thumb_url,
                "width": chosen.get("width") or img_w, "height": chosen.get("height") or img_h,
                "duration_seconds": dur_s,
                "format": "gif" if is_orig_gif else ("m3u8" if chosen.get("is_hls") else "mp4"),
                "author": author, "author_username": author_username, "created_at": created_at,
            })
            return items

    if orig_img:
        ext = Path(urlparse(orig_img).path).suffix.lower().lstrip(".") or ("gif" if is_orig_gif else "jpg")
        items.append({
            "id": pin_id or "pin_image", "pin_id": pin_id, "pin_url": pin_url, "url": pin_url,
            "title": title, "media_type": "gif" if is_orig_gif else "image",
            "is_video": False, "is_animated": is_orig_gif, "is_gif": is_orig_gif, "is_hls": False,
            "original_url": orig_img, "image_url": orig_img, "thumbnail_url": thumb_url or orig_img,
            "width": img_w, "height": img_h, "format": ext,
            "author": author, "author_username": author_username, "created_at": created_at,
        })
    return items


def _extract_json_blobs_from_html(html_text: str) -> list[Any]:
    if not html_text:
        return []
    blobs: list[Any] = []
    patterns = (
        r'<script[^>]+id="__PWS_DATA__"[^>]*>(.*?)</script>',
        r'<script[^>]+id="__PWS_INITIAL_PROPS__"[^>]*>(.*?)</script>',
        r'<script[^>]+data-relay-response="true"[^>]*>(.*?)</script>',
        r'<script[^>]+type="application/ld\+json"[^>]*>(.*?)</script>',
    )
    for pat in patterns:
        for match in re.finditer(pat, html_text, flags=re.DOTALL | re.IGNORECASE):
            raw = html.unescape(match.group(1).strip())
            if not raw:
                continue
            try:
                blobs.append(json.loads(raw))
            except json.JSONDecodeError:
                continue
    return blobs


def _find_pin_dicts_in_obj(obj: Any, target_pin_id: str = "", out: list[dict[str, Any]] | None = None, depth: int = 0) -> list[dict[str, Any]]:
    if out is None:
        out = []
    if depth > 14 or len(out) >= 120:
        return out
    if isinstance(obj, dict):
        pid = str(obj.get("id") or "")
        has_media = isinstance(obj.get("images"), dict) or isinstance(obj.get("videos"), dict) or isinstance(obj.get("story_pin_data"), dict)
        if has_media and (not target_pin_id or pid == target_pin_id):
            out.append(obj)
        for v in obj.values():
            if isinstance(v, (dict, list)):
                _find_pin_dicts_in_obj(v, target_pin_id=target_pin_id, out=out, depth=depth + 1)
    elif isinstance(obj, list):
        for item in obj:
            if isinstance(item, (dict, list)):
                _find_pin_dicts_in_obj(item, target_pin_id=target_pin_id, out=out, depth=depth + 1)
    return out


def _find_user_dict_in_obj(obj: Any, username: str = "", depth: int = 0) -> dict[str, Any] | None:
    if depth > 12:
        return None
    if isinstance(obj, dict):
        u_name = str(obj.get("username") or "").strip().lower()
        if u_name and (not username or u_name == username.lower()):
            if any(k in obj for k in ("follower_count", "pin_count", "board_count", "image_xlarge_url", "full_name")):
                return obj
        for v in obj.values():
            if isinstance(v, (dict, list)):
                found = _find_user_dict_in_obj(v, username=username, depth=depth + 1)
                if found:
                    return found
    elif isinstance(obj, list):
        for item in obj:
            if isinstance(item, (dict, list)):
                found = _find_user_dict_in_obj(item, username=username, depth=depth + 1)
                if found:
                    return found
    return None


def _extract_app_version_from_html(html_text: str) -> str:
    m = re.search(r'"appVersion"\s*:\s*"([^"]+)"', html_text or "")
    return m.group(1) if m else DEFAULT_APP_VERSION


def _looks_like_auth_wall(status_code: int, body_text: str, final_url: str = "") -> bool:
    if status_code in (401, 403):
        return True
    if "/login" in (final_url or "").lower():
        return True
    low = (body_text or "").lower()
    return any(marker in low for marker in _AUTH_WALL_MARKERS)


class PinterestClient:
    """Multi-layer Pinterest API / HTML / yt-dlp / RSS client."""

    def __init__(self, session_mgr: PinterestSessionManager | None = None) -> None:
        self.session_mgr = session_mgr or get_pinterest_session_manager()
        self._anon_cookies: dict[str, str] = {}
        self._app_version: str = DEFAULT_APP_VERSION
        self._bootstrapped = False

    def _effective_cookies(self) -> dict[str, str]:
        merged = dict(self._anon_cookies)
        merged.update(self.session_mgr.get_cookies_dict())
        return merged

    def _bootstrap_if_needed(self) -> None:
        if self._bootstrapped and self._effective_cookies().get("csrftoken"):
            return
        try:
            status, _headers, body, _final_url, resp_cookies = _http_request_raw(
                "https://www.pinterest.com/",
                cookies=self._effective_cookies(),
                timeout=15.0,
            )
            if status == 200:
                if resp_cookies:
                    self._anon_cookies.update(resp_cookies)
                self._app_version = _extract_app_version_from_html(body)
                self._bootstrapped = True
        except Exception as exc:
            logger.debug("Pinterest anonymous bootstrap skipped: %s", exc)

    def _api_headers(self, source_url: str, pws_handler: str) -> dict[str, str]:
        cookies = self._effective_cookies()
        headers = {
            "User-Agent": DEFAULT_USER_AGENT,
            "Accept": "application/json, text/javascript, */*, q=0.01",
            "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
            "X-Requested-With": "XMLHttpRequest",
            "X-Pinterest-AppState": "active",
            "X-Pinterest-PWS-Handler": pws_handler,
            "X-App-Version": self._app_version,
            "Referer": f"https://www.pinterest.com{source_url}",
        }
        csrf = cookies.get("csrftoken")
        if csrf:
            headers["X-CSRFToken"] = csrf
        return headers

    def resource_get(
        self,
        resource_name: str,
        *,
        source_url: str,
        options: dict[str, Any],
        pws_handler: str = "www/index.js",
    ) -> dict[str, Any]:
        self._bootstrap_if_needed()
        params = {
            "source_url": source_url,
            "data": json.dumps({"options": options, "context": {}}, separators=(",", ":")),
        }
        url = f"https://www.pinterest.com/resource/{resource_name}/get/"
        status, _resp_headers, body, final_url, resp_cookies = _http_request_raw(
            url,
            method="GET",
            headers=self._api_headers(source_url, pws_handler),
            cookies=self._effective_cookies(),
            params=params,
            timeout=DEFAULT_TIMEOUT,
        )
        if resp_cookies:
            self._anon_cookies.update(resp_cookies)

        if _looks_like_auth_wall(status, body, final_url):
            raise PinterestAuthRequiredError(
                f"O Pinterest bloqueou o acesso anônimo em {resource_name} (HTTP {status}). Conecte sua conta Pinterest.",
                status_code=status,
                url=url,
            )
        if status == 404 and not self.session_mgr.has_authenticated_session():
            raise PinterestAuthRequiredError(
                "O Pinterest retornou 404 no modo anônimo (possível pin/perfil restrito ou login wall). Conecte sua conta Pinterest.",
                status_code=404,
                url=url,
                reason="anonymous_404_possible_authwall",
            )
        if status != 200:
            raise PinterestExtractionError(f"Pinterest {resource_name} retornou HTTP {status}", status_code=status, url=url)

        try:
            payload = json.loads(body)
        except json.JSONDecodeError as exc:
            raise PinterestExtractionError(f"Resposta inválida de {resource_name}", status_code=status, url=url) from exc

        res_resp = payload.get("resource_response")
        if not isinstance(res_resp, dict):
            raise PinterestExtractionError(f"Estrutura inesperada em {resource_name}", status_code=status, url=url)

        err = res_resp.get("error")
        if err:
            err_msg = str(err.get("message") if isinstance(err, dict) else err)
            if any(m in err_msg.lower() for m in _AUTH_WALL_MARKERS):
                raise PinterestAuthRequiredError(err_msg, status_code=403, url=url)
            raise PinterestExtractionError(err_msg, status_code=status, url=url)

        return res_resp

    def _ytdlp_fallback_pin(self, pin_url: str, pin_id: str) -> list[dict[str, Any]]:
        if not HAS_YT_DLP or yt_dlp is None:
            return []
        ydl_opts: dict[str, Any] = {
            "quiet": True,
            "no_warnings": True,
            "skip_download": True,
            "noplaylist": True,
            "http_headers": {
                "User-Agent": DEFAULT_USER_AGENT,
                "Referer": "https://www.pinterest.com/",
                "X-Pinterest-PWS-Handler": "www/pin/[id].js",
            },
        }
        cookie_file = self.session_mgr.get_netscape_cookie_file()
        if cookie_file:
            ydl_opts["cookiefile"] = cookie_file

        try:
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(pin_url, download=False)
        except Exception as exc:
            logger.debug("yt-dlp Pinterest fallback failed for %s: %s", pin_url, exc)
            return []

        if not isinstance(info, dict):
            return []

        formats = info.get("formats") or []
        best_mp4: dict[str, Any] | None = None
        best_hls: dict[str, Any] | None = None
        best_mp4_score = -1
        best_hls_score = -1

        for fmt in formats:
            if not isinstance(fmt, dict) or not fmt.get("url"):
                continue
            f_url = str(fmt["url"])
            w = int(fmt.get("width") or 0)
            h = int(fmt.get("height") or 0)
            tbr = int(fmt.get("tbr") or 0)
            score = (w * h) * 1000 + tbr
            is_hls = ".m3u8" in f_url.lower() or "m3u8" in str(fmt.get("protocol") or "").lower()
            if is_hls:
                if score >= best_hls_score:
                    best_hls_score = score
                    best_hls = fmt
            elif fmt.get("ext") == "mp4" or ".mp4" in f_url.lower():
                if score >= best_mp4_score:
                    best_mp4_score = score
                    best_mp4 = fmt

        chosen = best_mp4 or best_hls
        if best_hls and best_mp4:
            if (int(best_hls.get("width") or 0) * int(best_hls.get("height") or 0)) > (
                int(best_mp4.get("width") or 0) * int(best_mp4.get("height") or 0)
            ):
                chosen = best_hls

        direct_url = str((chosen or info).get("url") or "")
        if not direct_url:
            return []
        is_hls = ".m3u8" in direct_url.lower()
        thumb = upgrade_pinimg_to_original(str(info.get("thumbnail") or ""))
        return [{
            "id": pin_id or str(info.get("id") or "pin_ytdlp"),
            "pin_id": pin_id or str(info.get("id") or ""),
            "pin_url": pin_url,
            "url": pin_url,
            "title": str(info.get("title") or f"Pinterest Pin {pin_id}").strip()[:180],
            "media_type": "video",
            "is_video": True,
            "is_animated": True,
            "is_gif": False,
            "is_hls": is_hls,
            "original_url": direct_url,
            "video_url": direct_url,
            "video_stream_url": direct_url,
            "video_mp4_url": str(best_mp4["url"]) if best_mp4 else None,
            "video_hls_url": str(best_hls["url"]) if best_hls else None,
            "thumbnail_url": thumb,
            "poster_url": thumb,
            "width": int((chosen or info).get("width") or 0),
            "height": int((chosen or info).get("height") or 0),
            "duration_seconds": float(info.get("duration") or 0.0),
            "format": "m3u8" if is_hls else "mp4",
            "author": str(info.get("uploader") or ""),
            "author_username": str(info.get("uploader_id") or ""),
            "created_at": "",
        }]

    def _rss_fallback_pins(self, rss_url: str) -> list[dict[str, Any]]:
        try:
            status, _headers, body, _final_url, _cookies = _http_request_raw(
                rss_url, cookies=self._effective_cookies(), timeout=15.0
            )
            if status != 200 or "<rss" not in body.lower():
                return []
            root = ET.fromstring(body)
        except Exception:
            return []

        items: list[dict[str, Any]] = []
        for idx, elem in enumerate(root.findall(".//item"), start=1):
            link = (elem.findtext("link") or "").strip()
            title = (elem.findtext("title") or f"Pin {idx}").strip()
            desc = elem.findtext("description") or ""
            img_match = re.search(r'<img[^>]+src="([^"]+)"', desc, re.IGNORECASE)
            raw_img = img_match.group(1) if img_match else ""
            orig_img = upgrade_pinimg_to_original(raw_img)
            pin_match = _PIN_ID_FROM_PATH_RE.search(link)
            pin_id = pin_match.group(1) if pin_match else f"rss_{idx}"
            if not orig_img:
                continue
            is_gif = orig_img.lower().split("?")[0].endswith(".gif")
            items.append({
                "id": pin_id, "pin_id": pin_id,
                "pin_url": link or f"https://www.pinterest.com/pin/{pin_id}/",
                "url": link or f"https://www.pinterest.com/pin/{pin_id}/",
                "title": title[:180], "media_type": "gif" if is_gif else "image",
                "is_video": False, "is_animated": is_gif, "is_gif": is_gif, "is_hls": False,
                "original_url": orig_img, "image_url": orig_img, "thumbnail_url": raw_img or orig_img,
                "width": 0, "height": 0, "format": "gif" if is_gif else "jpg",
                "author": "", "author_username": "",
                "created_at": (elem.findtext("pubDate") or "").strip(),
            })
        return items

    def fetch_pin(self, url_or_id: str) -> dict[str, Any]:
        raw = (url_or_id or "").strip()
        if raw.isdigit():
            pin_id = raw
            canonical = f"https://www.pinterest.com/pin/{pin_id}/"
        else:
            info = parse_pinterest_url(raw)
            if info.kind == "shortlink":
                canonical = resolve_shortlink(raw, self.session_mgr)
                info = parse_pinterest_url(canonical)
            if info.kind == "direct_media":
                orig = upgrade_pinimg_to_original(info.canonical_url)
                is_vid = info.media_ext in ("mp4", "m3u8", "webm", "mov")
                is_gif = info.media_ext == "gif"
                item = {
                    "id": "direct_media", "pin_id": "", "pin_url": orig, "url": orig,
                    "title": Path(urlparse(orig).path).name or "Pinterest Media",
                    "media_type": "video" if is_vid else ("gif" if is_gif else "image"),
                    "is_video": is_vid, "is_animated": is_vid or is_gif, "is_gif": is_gif,
                    "is_hls": info.media_ext == "m3u8", "original_url": orig,
                    "image_url": "" if is_vid else orig,
                    "video_url": orig if is_vid else None,
                    "video_stream_url": orig if is_vid else None,
                    "video_mp4_url": orig if info.media_ext == "mp4" else None,
                    "video_hls_url": orig if info.media_ext == "m3u8" else None,
                    "thumbnail_url": "" if is_vid else orig,
                    "width": 0, "height": 0, "format": info.media_ext or ("mp4" if is_vid else "jpg"),
                }
                return {"pin_id": "", "url": orig, "title": item["title"], "items": [item], **item}
            if info.kind != "pin" or not info.pin_id:
                raise PinterestExtractionError(f"URL não corresponde a um Pin válido: {url_or_id}", url=url_or_id)
            pin_id = info.pin_id
            canonical = info.canonical_url

        last_auth_err: PinterestAuthRequiredError | None = None
        pin_dict: dict[str, Any] | None = None

        for fsk in ("unauth_react_main_pin", "detailed"):
            try:
                res = self.resource_get(
                    "PinResource",
                    source_url=f"/pin/{pin_id}/",
                    options={"id": pin_id, "field_set_key": fsk},
                    pws_handler="www/pin/[id].js",
                )
                data = res.get("data")
                if isinstance(data, dict) and (data.get("images") or data.get("videos") or data.get("story_pin_data")):
                    pin_dict = data
                    break
            except PinterestAuthRequiredError as exc:
                last_auth_err = exc
            except PinterestExtractionError:
                continue

        if pin_dict is None:
            try:
                status, _h, body, final_url, resp_cookies = _http_request_raw(
                    canonical, cookies=self._effective_cookies(), timeout=DEFAULT_TIMEOUT
                )
                if resp_cookies:
                    self._anon_cookies.update(resp_cookies)
                if status == 200:
                    for blob in _extract_json_blobs_from_html(body):
                        matches = _find_pin_dicts_in_obj(blob, target_pin_id=pin_id)
                        if matches:
                            pin_dict = matches[0]
                            break
                elif _looks_like_auth_wall(status, body, final_url):
                    last_auth_err = PinterestAuthRequiredError(status_code=status, url=canonical)
            except Exception as exc:
                logger.debug("Pinterest HTML fallback failed for pin %s: %s", pin_id, exc)

        items = extract_pin_media_items(pin_dict, fallback_url=canonical) if pin_dict else []

        if not items or (pin_dict and pin_dict.get("is_video") and not any(i.get("video_stream_url") for i in items)):
            yt_items = self._ytdlp_fallback_pin(canonical, pin_id)
            if yt_items:
                items = yt_items

        if not items:
            if last_auth_err is not None:
                raise last_auth_err
            raise PinterestExtractionError(f"Não foi possível extrair mídia do Pin {pin_id}.", url=canonical)

        primary = items[0]
        return {
            "pin_id": pin_id,
            "url": canonical,
            "title": primary.get("title") or f"Pinterest Pin {pin_id}",
            "media_type": primary.get("media_type") or "image",
            "is_video": bool(primary.get("is_video")),
            "is_gif": bool(primary.get("is_gif")),
            "is_animated": bool(primary.get("is_animated")),
            "is_hls": bool(primary.get("is_hls")),
            "original_url": primary.get("original_url") or "",
            "image_url": primary.get("image_url") or primary.get("thumbnail_url") or "",
            "thumbnail_url": primary.get("thumbnail_url") or "",
            "poster_url": primary.get("poster_url") or primary.get("thumbnail_url") or "",
            "video_url": primary.get("video_url"),
            "video_stream_url": primary.get("video_stream_url"),
            "video_mp4_url": primary.get("video_mp4_url"),
            "video_hls_url": primary.get("video_hls_url"),
            "width": primary.get("width") or 0,
            "height": primary.get("height") or 0,
            "duration_seconds": primary.get("duration_seconds") or 0.0,
            "format": primary.get("format") or "jpg",
            "author": primary.get("author") or "",
            "author_username": primary.get("author_username") or "",
            "items": items,
        }

    def fetch_board(self, url: str, *, max_items: int = 120, bookmark: str | None = None) -> dict[str, Any]:
        info = parse_pinterest_url(url)
        if info.kind == "shortlink":
            info = parse_pinterest_url(resolve_shortlink(url, self.session_mgr))
        if info.kind not in ("board", "section") or not info.username or not info.board_slug:
            raise PinterestExtractionError(f"URL não corresponde a um Board válido: {url}", url=url)

        board_path = f"/{info.username}/{info.board_slug}/"
        board_meta: dict[str, Any] = {
            "id": "", "name": info.board_slug.replace("-", " ").title(),
            "url": f"https://www.pinterest.com{board_path}", "pin_count": None,
            "cover_url": "", "sections": [],
        }
        try:
            b_res = self.resource_get(
                "BoardResource", source_url=board_path,
                options={"username": info.username, "slug": info.board_slug, "field_set_key": "detailed"},
                pws_handler="www/[username]/[slug].js",
            )
            b_data = b_res.get("data")
            if isinstance(b_data, dict):
                board_meta["id"] = str(b_data.get("id") or "")
                board_meta["name"] = str(b_data.get("name") or board_meta["name"])
                board_meta["pin_count"] = b_data.get("pin_count")
                board_meta["cover_url"] = upgrade_pinimg_to_original(
                    str(b_data.get("image_cover_hd_url") or b_data.get("image_thumbnail_url") or "")
                )
        except PinterestAuthRequiredError:
            raise
        except PinterestExtractionError:
            pass

        items: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        current_bookmark = bookmark
        has_more = False
        pages_fetched = 0

        if board_meta["id"]:
            while len(items) < max_items and pages_fetched < 12:
                opts: dict[str, Any] = {
                    "board_id": board_meta["id"],
                    "board_url": board_path,
                    "page_size": min(50, max(25, max_items - len(items))),
                    "gated": False,
                }
                if current_bookmark:
                    opts["bookmarks"] = [current_bookmark]
                res = self.resource_get(
                    "BoardFeedResource", source_url=board_path, options=opts, pws_handler="www/[username]/[slug].js"
                )
                pages_fetched += 1
                data_list = res.get("data") if isinstance(res.get("data"), list) else []
                for pin in data_list:
                    for m in extract_pin_media_items(pin, fallback_url=board_meta["url"]):
                        key = f"{m.get('id')}|{m.get('original_url')}"
                        if key in seen_ids:
                            continue
                        seen_ids.add(key)
                        items.append(m)
                        if len(items) >= max_items:
                            break
                    if len(items) >= max_items:
                        break
                next_bm = res.get("bookmark")
                if isinstance(next_bm, str) and next_bm and next_bm != "-end-":
                    current_bookmark = next_bm
                    has_more = True
                else:
                    current_bookmark = None
                    has_more = False
                    break

        if not items:
            rss_items = self._rss_fallback_pins(f"https://www.pinterest.com/{info.username}/{info.board_slug}.rss")
            items.extend(rss_items[:max_items])

        return {
            "id": board_meta["id"], "name": board_meta["name"], "title": board_meta["name"],
            "url": board_meta["url"], "username": info.username, "board_slug": info.board_slug,
            "pin_count": board_meta["pin_count"] or len(items),
            "cover_url": board_meta["cover_url"] or (items[0].get("thumbnail_url") if items else ""),
            "sections": board_meta["sections"], "items": items, "pins": items,
            "next_bookmark": current_bookmark, "has_more": has_more,
        }

    def fetch_profile(
        self, url_or_username: str, *, max_pins: int = 80, max_boards: int = 50, bookmark: str | None = None
    ) -> dict[str, Any]:
        raw = (url_or_username or "").strip()
        if raw.startswith("@") or ("://" not in raw and "/" not in raw):
            username = raw.lstrip("@")
            canonical = f"https://www.pinterest.com/{username}/"
        else:
            info = parse_pinterest_url(raw)
            if info.kind == "shortlink":
                info = parse_pinterest_url(resolve_shortlink(raw, self.session_mgr))
            username = info.username
            canonical = f"https://www.pinterest.com/{username}/" if username else info.canonical_url

        if not username:
            raise PinterestExtractionError(f"Não foi possível identificar o usuário do Pinterest em: {url_or_username}", url=url_or_username)

        profile_meta: dict[str, Any] = {
            "username": username, "url": canonical, "full_name": username, "name": username,
            "bio": "", "avatar_url": "", "banner_url": "", "follower_count": None,
            "following_count": None, "pin_count": None, "board_count": None,
            "verified": False, "website_url": "",
        }
        last_auth_err: PinterestAuthRequiredError | None = None

        try:
            u_res = self.resource_get(
                "UserResource", source_url=f"/{username}/",
                options={"username": username, "field_set_key": "profile"},
                pws_handler="www/[username].js",
            )
            if isinstance(u_res.get("data"), dict):
                self._apply_user_meta(profile_meta, u_res["data"])
        except PinterestAuthRequiredError as exc:
            last_auth_err = exc
        except PinterestExtractionError:
            pass

        if not profile_meta["avatar_url"]:
            try:
                status, _h, body, final_url, resp_cookies = _http_request_raw(
                    canonical, cookies=self._effective_cookies(), timeout=DEFAULT_TIMEOUT
                )
                if resp_cookies:
                    self._anon_cookies.update(resp_cookies)
                if status == 200:
                    for blob in _extract_json_blobs_from_html(body):
                        u_found = _find_user_dict_in_obj(blob, username=username)
                        if u_found:
                            self._apply_user_meta(profile_meta, u_found)
                            break
                elif _looks_like_auth_wall(status, body, final_url):
                    last_auth_err = PinterestAuthRequiredError(status_code=status, url=canonical)
            except Exception:
                pass

        boards: list[dict[str, Any]] = []
        board_bm: str | None = None
        board_pages = 0
        while len(boards) < max_boards and board_pages < 6:
            try:
                b_opts: dict[str, Any] = {
                    "username": username, "sort": "last_pinned_to",
                    "page_size": min(50, max_boards - len(boards)),
                }
                if board_bm:
                    b_opts["bookmarks"] = [board_bm]
                b_res = self.resource_get(
                    "BoardsResource", source_url=f"/{username}/", options=b_opts, pws_handler="www/[username].js"
                )
                board_pages += 1
                for b in b_res.get("data") or []:
                    if not isinstance(b, dict):
                        continue
                    b_url = str(b.get("url") or "").strip()
                    if b_url and not b_url.startswith("http"):
                        b_url = f"https://www.pinterest.com{b_url}"
                    if not b_url:
                        continue
                    boards.append({
                        "id": str(b.get("id") or ""),
                        "name": str(b.get("name") or "Board").strip(),
                        "title": str(b.get("name") or "Board").strip(),
                        "url": b_url,
                        "pin_count": b.get("pin_count"),
                        "cover_url": upgrade_pinimg_to_original(
                            str(b.get("image_cover_hd_url") or b.get("image_thumbnail_url") or "")
                        ),
                        "updated_at": str(b.get("board_order_modified_at") or ""),
                    })
                    if len(boards) >= max_boards:
                        break
                nxt = b_res.get("bookmark")
                if isinstance(nxt, str) and nxt and nxt != "-end-":
                    board_bm = nxt
                else:
                    break
            except PinterestAuthRequiredError as exc:
                last_auth_err = exc
                break
            except PinterestExtractionError:
                break

        pins: list[dict[str, Any]] = []
        seen_keys: set[str] = set()
        pin_bm = bookmark
        has_more_pins = False
        pin_pages = 0
        while len(pins) < max_pins and pin_pages < 8:
            try:
                p_opts: dict[str, Any] = {
                    "username": username, "gated": False,
                    "page_size": min(50, max(25, max_pins - len(pins))),
                }
                if pin_bm:
                    p_opts["bookmarks"] = [pin_bm]
                p_res = self.resource_get(
                    "UserPinsResource", source_url=f"/{username}/", options=p_opts, pws_handler="www/[username].js"
                )
                pin_pages += 1
                for pin in p_res.get("data") or []:
                    for m in extract_pin_media_items(pin, fallback_url=canonical):
                        key = f"{m.get('id')}|{m.get('original_url')}"
                        if key in seen_keys:
                            continue
                        seen_keys.add(key)
                        pins.append(m)
                        if len(pins) >= max_pins:
                            break
                    if len(pins) >= max_pins:
                        break
                nxt = p_res.get("bookmark")
                if isinstance(nxt, str) and nxt and nxt != "-end-":
                    pin_bm = nxt
                    has_more_pins = True
                else:
                    pin_bm = None
                    has_more_pins = False
                    break
            except PinterestAuthRequiredError as exc:
                last_auth_err = exc
                break
            except PinterestExtractionError:
                break

        if not pins:
            rss_items = self._rss_fallback_pins(f"https://www.pinterest.com/{username}/feed.rss")
            pins.extend(rss_items[:max_pins])

        if not pins and not boards and last_auth_err is not None:
            raise last_auth_err

        videos = [p for p in pins if p.get("media_type") == "video"]
        gifs = [p for p in pins if p.get("media_type") == "gif"]
        images = [p for p in pins if p.get("media_type") == "image"]

        return {
            **profile_meta,
            "boards": boards, "pins": pins, "items": pins,
            "videos": videos, "gifs": gifs, "images": images,
            "next_bookmark": pin_bm, "has_more": has_more_pins,
            "auth_required": last_auth_err is not None and not pins,
        }

    def fetch_search(self, url: str, *, max_items: int = 80, bookmark: str | None = None) -> dict[str, Any]:
        info = parse_pinterest_url(url)
        query = info.query or ""
        if not query:
            raise PinterestExtractionError("Termo de busca vazio na URL do Pinterest.", url=url)
        items: list[dict[str, Any]] = []
        seen_keys: set[str] = set()
        current_bm = bookmark
        has_more = False
        pages = 0
        while len(items) < max_items and pages < 6:
            opts: dict[str, Any] = {
                "query": query, "scope": "pins",
                "page_size": min(50, max(25, max_items - len(items))), "gated": False,
            }
            if current_bm:
                opts["bookmarks"] = [current_bm]
            res = self.resource_get(
                "BaseSearchResource",
                source_url=f"/search/pins/?q={urlencode({'q': query})[2:]}",
                options=opts,
                pws_handler="www/search/[scope].js",
            )
            pages += 1
            data_obj = res.get("data")
            results = data_obj.get("results") if isinstance(data_obj, dict) else (data_obj if isinstance(data_obj, list) else [])
            for pin in results or []:
                for m in extract_pin_media_items(pin, fallback_url=info.canonical_url):
                    key = f"{m.get('id')}|{m.get('original_url')}"
                    if key in seen_keys:
                        continue
                    seen_keys.add(key)
                    items.append(m)
                    if len(items) >= max_items:
                        break
                if len(items) >= max_items:
                    break
            nxt = res.get("bookmark")
            if isinstance(nxt, str) and nxt and nxt != "-end-":
                current_bm = nxt
                has_more = True
            else:
                current_bm = None
                has_more = False
                break
        return {
            "title": f"Pinterest: {query}", "url": info.canonical_url, "query": query,
            "items": items, "next_bookmark": current_bm, "has_more": has_more,
        }

    @staticmethod
    def _apply_user_meta(target: dict[str, Any], user: dict[str, Any]) -> None:
        if user.get("full_name"):
            target["full_name"] = str(user["full_name"]).strip()
            target["name"] = target["full_name"]
        if user.get("about") is not None:
            target["bio"] = str(user.get("about") or "").strip()
        avatar = user.get("image_xlarge_url") or user.get("image_large_url") or user.get("image_medium_url") or ""
        if avatar:
            target["avatar_url"] = upgrade_pinimg_to_original(str(avatar))
        banner = user.get("profile_cover")
        if isinstance(banner, dict):
            b_img = (banner.get("images") or {}).get("originals", {}).get("url") or banner.get("source") or ""
            if b_img:
                target["banner_url"] = upgrade_pinimg_to_original(str(b_img))
        for k in ("follower_count", "following_count", "pin_count", "board_count"):
            if user.get(k) is not None:
                target[k] = user.get(k)
        if user.get("is_verified_merchant") or user.get("verified_identity"):
            target["verified"] = True
        if user.get("website_url"):
            target["website_url"] = str(user["website_url"]).strip()


def _filter_items_by_media_type(items: list[dict[str, Any]], media_type_filter: str) -> list[dict[str, Any]]:
    flt = (media_type_filter or "all").strip().lower()
    if flt in ("", "all"):
        return items
    if flt in ("video", "videos"):
        return [i for i in items if i.get("media_type") == "video" or i.get("is_video") or i.get("video_stream_url")]
    if flt in ("gif", "gifs"):
        return [i for i in items if i.get("media_type") == "gif" or i.get("is_gif")]
    if flt in ("image", "images", "photo", "photos"):
        return [i for i in items if i.get("media_type") == "image"]
    return items


def extract_pin(url_or_id: str, session_mgr: PinterestSessionManager | None = None) -> dict[str, Any]:
    return PinterestClient(session_mgr=session_mgr).fetch_pin(url_or_id)


def extract_board(
    url: str, max_items: int = 120, bookmark: str | None = None, session_mgr: PinterestSessionManager | None = None
) -> dict[str, Any]:
    return PinterestClient(session_mgr=session_mgr).fetch_board(url, max_items=max_items, bookmark=bookmark)


def extract_profile(
    url_or_username: str, max_pins: int = 80, max_boards: int = 50, bookmark: str | None = None, session_mgr: PinterestSessionManager | None = None
) -> dict[str, Any]:
    return PinterestClient(session_mgr=session_mgr).fetch_profile(
        url_or_username, max_pins=max_pins, max_boards=max_boards, bookmark=bookmark
    )


def extract_url_media(
    url: str, media_type_filter: str = "all", max_items: int = 120, bookmark: str | None = None, session_mgr: PinterestSessionManager | None = None
) -> dict[str, Any]:
    client = PinterestClient(session_mgr=session_mgr)
    info = parse_pinterest_url(url)
    if info.kind == "shortlink":
        info = parse_pinterest_url(resolve_shortlink(url, client.session_mgr))

    if info.kind in ("pin", "direct_media"):
        data = client.fetch_pin(info.canonical_url)
        raw_items = list(data.get("items") or [])
        filtered = _filter_items_by_media_type(raw_items, media_type_filter)
        return {
            "kind": info.kind, "title": data.get("title") or "Pinterest Pin",
            "url": data.get("url") or info.canonical_url, "items": filtered,
            "all_items_count": len(raw_items), "next_bookmark": None, "has_more": False,
        }

    if info.kind in ("board", "section"):
        data = client.fetch_board(info.canonical_url, max_items=max_items, bookmark=bookmark)
        raw_items = list(data.get("items") or [])
        filtered = _filter_items_by_media_type(raw_items, media_type_filter)
        return {
            "kind": info.kind, "title": data.get("title") or info.board_slug,
            "url": data.get("url") or info.canonical_url, "items": filtered,
            "all_items_count": len(raw_items), "next_bookmark": data.get("next_bookmark"),
            "has_more": bool(data.get("has_more")),
        }

    if info.kind == "profile":
        data = client.fetch_profile(info.canonical_url, max_pins=max_items, max_boards=50, bookmark=bookmark)
        raw_items = list(data.get("pins") or [])
        effective_filter = "gifs" if info.profile_tab == "_gifs" and (media_type_filter or "all").lower() in ("", "all", "gif", "gifs") else media_type_filter
        filtered = _filter_items_by_media_type(raw_items, effective_filter)
        return {
            "kind": "profile", "title": data.get("name") or info.username,
            "url": data.get("url") or info.canonical_url, "items": filtered,
            "boards": data.get("boards") or [], "all_items_count": len(raw_items),
            "next_bookmark": data.get("next_bookmark"), "has_more": bool(data.get("has_more")),
        }

    if info.kind == "search":
        data = client.fetch_search(info.canonical_url, max_items=max_items, bookmark=bookmark)
        raw_items = list(data.get("items") or [])
        filtered = _filter_items_by_media_type(raw_items, media_type_filter)
        return {
            "kind": "search", "title": data.get("title") or "Pinterest Search",
            "url": data.get("url") or info.canonical_url, "items": filtered,
            "all_items_count": len(raw_items), "next_bookmark": data.get("next_bookmark"),
            "has_more": bool(data.get("has_more")),
        }

    raise PinterestExtractionError(f"Tipo de URL do Pinterest não suportado: {url}", url=url)


async def async_extract_pin(url_or_id: str, session_mgr: PinterestSessionManager | None = None) -> dict[str, Any]:
    return await asyncio.to_thread(extract_pin, url_or_id, session_mgr)


async def async_extract_board(
    url: str, max_items: int = 120, bookmark: str | None = None, session_mgr: PinterestSessionManager | None = None
) -> dict[str, Any]:
    return await asyncio.to_thread(extract_board, url, max_items, bookmark, session_mgr)


async def async_extract_profile(
    url_or_username: str,
    max_pins: int = 80,
    max_boards: int = 50,
    bookmark: str | None = None,
    session_mgr: PinterestSessionManager | None = None,
    on_partial: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
) -> dict[str, Any]:
    result = await asyncio.to_thread(extract_profile, url_or_username, max_pins, max_boards, bookmark, session_mgr)
    if on_partial is not None:
        try:
            await on_partial(result)
        except Exception:
            pass
    return result


async def async_extract_url_media(
    url: str, media_type_filter: str = "all", max_items: int = 120, bookmark: str | None = None, session_mgr: PinterestSessionManager | None = None
) -> dict[str, Any]:
    return await asyncio.to_thread(extract_url_media, url, media_type_filter, max_items, bookmark, session_mgr)


def browse_pinterest(
    category: str = "popular",
    subfilter: str = "",
    cursor: str | None = None,
    limit: int = 36,
    session_mgr: PinterestSessionManager | None = None,
) -> dict[str, Any]:
    """Browse Pinterest discovery feed for Timeline Explore / Explore Portals."""
    client = PinterestClient(session_mgr=session_mgr)
    cat = (category or "popular").strip().lower()
    sub = (subfilter or "").strip().lower()
    if sub.startswith("pin-cat-"):
        sub = sub[len("pin-cat-"):]

    # Map category/subfilter to either authenticated Homefeed or targeted Search feed
    query_map = {
        "all": "",
        "design": "ui ux design motion",
        "motion": "3d motion design animation",
        "art": "digital art illustration",
        "photography": "photography aesthetic",
        "photo": "photography aesthetic",
        "architecture": "architecture interior design",
        "arch": "architecture interior design",
        "fashion": "fashion editorial style",
        "wallpaper": "aesthetic wallpaper 4k",
        "anime": "anime illustration art",
        "gaming": "game art concept design",
        "food": "gourmet food photography",
        "cars": "supercar automotive photography",
        "nature": "nature landscape photography",
        "videos": "motion video animation",
        "gifs": "gif loop animation",
    }
    if sub in query_map:
        search_query = query_map[sub]
    elif sub:
        search_query = sub.replace("-", " ").replace("_", " ").strip()
    else:
        search_query = ""

    if cat == "videos" and "video" not in search_query:
        search_query = f"{search_query} video animation".strip()
    elif cat == "gifs" and "gif" not in search_query:
        search_query = f"{search_query} gif loop animation".strip()
    elif cat == "photos":
        search_query = search_query or "photography aesthetic wallpaper"

    items: list[dict[str, Any]] = []
    next_bm: str | None = None
    has_more = False
    pin_origin = "https://www.pinterest.com"

    # 1) When authenticated and browsing general popular/recent without subfilter, use UserHomefeedResource
    if not search_query and client.session_mgr.has_authenticated_session():
        try:
            opts: dict[str, Any] = {"page_size": min(50, max(20, limit)), "gated": False}
            if cursor:
                opts["bookmarks"] = [cursor]
            res = client.resource_get(
                "UserHomefeedResource",
                source_url="/",
                options=opts,
                pws_handler="www/index.js",
            )
            for pin in res.get("data") or []:
                for m in extract_pin_media_items(pin, fallback_url=f"{pin_origin}/"):
                    items.append(m)
                    if len(items) >= limit:
                        break
                if len(items) >= limit:
                    break
            nxt = res.get("bookmark")
            if isinstance(nxt, str) and nxt and nxt != "-end-":
                next_bm = nxt
                has_more = True
        except Exception:
            items = []

    # 2) Fallback or specific category/subfilter -> BaseSearchResource
    if not items:
        q = search_query or ("trending aesthetic design" if cat == "popular" else "new creative inspiration")
        search_path = "/search/" + "pins/"
        search_url = f"{pin_origin}{search_path}?{urlencode({'q': q})}"
        s_res = client.fetch_search(search_url, max_items=limit, bookmark=cursor)
        raw_items = list(s_res.get("items") or [])
        if cat == "videos":
            filtered = [i for i in raw_items if i.get("is_video") or i.get("video_stream_url")]
            items = filtered or raw_items
        elif cat == "gifs":
            filtered = [i for i in raw_items if i.get("is_gif") or i.get("media_type") == "gif"]
            items = filtered or raw_items
        else:
            items = raw_items
        next_bm = s_res.get("next_bookmark")
        has_more = bool(s_res.get("has_more"))

    return {
        "category": cat,
        "subfilter": sub,
        "items": items[:limit],
        "next_bookmark": next_bm,
        "has_more": has_more,
    }


async def async_browse_pinterest(
    category: str = "popular",
    subfilter: str = "",
    cursor: str | None = None,
    limit: int = 36,
    session_mgr: PinterestSessionManager | None = None,
) -> dict[str, Any]:
    return await asyncio.to_thread(browse_pinterest, category, subfilter, cursor, limit, session_mgr)


def search_pinterest_unified(
    query: str,
    category: str = "posts",
    cursor: str | None = None,
    limit: int = 24,
    session_mgr: PinterestSessionManager | None = None,
) -> dict[str, Any]:
    """Unified Pinterest search for Timeline Omni-Search (pins, videos, gifs, boards, profiles)."""
    q = (query or "").strip()
    if not q:
        return {"items": [], "profiles": [], "boards": [], "next_bookmark": None, "has_more": False}

    client = PinterestClient(session_mgr=session_mgr)
    cat = (category or "posts").strip().lower()
    pin_origin = "https://www.pinterest.com"
    search_path = "/search/" + "pins/"

    # 1) Boards search ("playlists" or "boards")
    if cat in {"playlists", "boards"}:
        boards: list[dict[str, Any]] = []
        next_bm: str | None = None
        has_more = False
        try:
            opts: dict[str, Any] = {
                "query": q,
                "scope": "boards",
                "page_size": min(50, max(15, limit)),
                "rs": "typed",
            }
            if cursor:
                opts["bookmarks"] = [cursor]
            res = client.resource_get(
                "BaseSearchResource",
                source_url=f"/search/boards/?{urlencode({'q': q})}",
                options=opts,
                pws_handler="www/search/[scope].js",
            )
            raw_list = res.get("data") or []
            if isinstance(raw_list, dict):
                raw_list = raw_list.get("results") or []
            for b in raw_list:
                if not isinstance(b, dict):
                    continue
                b_url = str(b.get("url") or "").strip()
                if b_url and b_url.startswith("/"):
                    b_url = f"{pin_origin}{b_url}"
                if not b_url:
                    continue
                owner = b.get("owner") if isinstance(b.get("owner"), dict) else {}
                owner_u = str(owner.get("username") or "").strip().lstrip("@")
                owner_name = str(owner.get("full_name") or owner_u or "Pinterest").strip()
                owner_avatar = str(owner.get("image_medium_url") or owner.get("image_small_url") or "")
                thumbs = b.get("image_thumbnail_url") or ""
                if not thumbs and isinstance(b.get("images"), dict):
                    for val in b["images"].values():
                        if isinstance(val, list) and val and isinstance(val[0], dict) and val[0].get("url"):
                            thumbs = str(val[0]["url"])
                            break
                boards.append({
                    "id": str(b.get("id") or b_url),
                    "title": str(b.get("name") or "Board")[:160],
                    "url": b_url,
                    "thumbnail": str(thumbs or ""),
                    "pin_count": int(b.get("pin_count") or 0),
                    "author": owner_name,
                    "author_username": owner_u,
                    "author_avatar": owner_avatar,
                })
                if len(boards) >= limit:
                    break
            nxt = res.get("bookmark")
            if isinstance(nxt, str) and nxt and nxt != "-end-":
                next_bm = nxt
                has_more = True
        except Exception:
            boards = []
        return {"items": [], "profiles": [], "boards": boards[:limit], "next_bookmark": next_bm, "has_more": has_more}

    # 2) Profiles / People search
    if cat == "profiles":
        profiles: list[dict[str, Any]] = []
        seen_u: set[str] = set()
        next_bm = None
        has_more = False
        try:
            opts = {
                "query": q,
                "scope": "people",
                "page_size": min(50, max(15, limit)),
                "rs": "typed",
            }
            if cursor:
                opts["bookmarks"] = [cursor]
            res = client.resource_get(
                "BaseSearchResource",
                source_url=f"/search/users/?{urlencode({'q': q})}",
                options=opts,
                pws_handler="www/search/[scope].js",
            )
            raw_list = res.get("data") or []
            if isinstance(raw_list, dict):
                raw_list = raw_list.get("results") or []
            for u in raw_list:
                if not isinstance(u, dict):
                    continue
                uname = str(u.get("username") or "").strip().lstrip("@")
                if not uname or uname.lower() in seen_u:
                    continue
                seen_u.add(uname.lower())
                profiles.append({
                    "id": f"pinterest:{uname}",
                    "username": uname,
                    "name": str(u.get("full_name") or uname).strip(),
                    "avatar": str(u.get("image_xlarge_url") or u.get("image_large_url") or u.get("image_medium_url") or ""),
                    "profile_url": f"{pin_origin}/{uname}/",
                    "verified": bool(u.get("verified_identity") or u.get("is_verified_merchant")),
                    "bio": str(u.get("about") or "")[:240],
                    "followers": int(u.get("follower_count") or 0),
                    "pin_count": int(u.get("pin_count") or 0),
                })
                if len(profiles) >= limit:
                    break
            nxt = res.get("bookmark")
            if isinstance(nxt, str) and nxt and nxt != "-end-":
                next_bm = nxt
                has_more = True
        except Exception:
            profiles = []

        # Fallback: derive unique creators from pin search if people scope returned empty
        if not profiles:
            s_url = f"{pin_origin}{search_path}?{urlencode({'q': q})}"
            s_res = client.fetch_search(s_url, max_items=min(30, limit * 2), bookmark=cursor)
            for it in s_res.get("items") or []:
                uname = str(it.get("author_username") or "").strip().lstrip("@")
                if not uname or uname.lower() in seen_u:
                    continue
                seen_u.add(uname.lower())
                profiles.append({
                    "id": f"pinterest:{uname}",
                    "username": uname,
                    "name": str(it.get("author") or uname).strip(),
                    "avatar": str(it.get("author_avatar") or ""),
                    "profile_url": f"{pin_origin}/{uname}/",
                    "verified": False,
                    "bio": "",
                    "followers": 0,
                    "pin_count": 0,
                })
                if len(profiles) >= limit:
                    break
            next_bm = s_res.get("next_bookmark")
            has_more = bool(s_res.get("has_more"))
        return {"items": [], "profiles": profiles[:limit], "boards": [], "next_bookmark": next_bm, "has_more": has_more}

    # 3) Pins search (videos, gifs, albums/photos, posts)
    eff_q = q
    if cat == "videos" and "video" not in q.lower():
        eff_q = f"{q} video"
    elif cat == "gifs" and "gif" not in q.lower():
        eff_q = f"{q} gif"

    search_url = f"{pin_origin}{search_path}?{urlencode({'q': eff_q})}"
    s_res = client.fetch_search(search_url, max_items=min(48, max(limit, 24)), bookmark=cursor)
    raw_items = list(s_res.get("items") or [])
    if cat == "videos":
        filtered = [i for i in raw_items if i.get("is_video") or i.get("video_stream_url")]
        items = filtered or raw_items
    elif cat == "gifs":
        filtered = [i for i in raw_items if i.get("is_gif") or i.get("media_type") == "gif"]
        items = filtered or raw_items
    elif cat == "albums":
        filtered = [i for i in raw_items if not i.get("is_video") and not i.get("is_gif")]
        items = filtered or raw_items
    else:
        items = raw_items

    return {
        "items": items[:limit],
        "profiles": [],
        "boards": [],
        "next_bookmark": s_res.get("next_bookmark"),
        "has_more": bool(s_res.get("has_more")),
    }


async def async_search_pinterest_unified(
    query: str,
    category: str = "posts",
    cursor: str | None = None,
    limit: int = 24,
    session_mgr: PinterestSessionManager | None = None,
) -> dict[str, Any]:
    return await asyncio.to_thread(search_pinterest_unified, query, category, cursor, limit, session_mgr)
