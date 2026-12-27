"""Pure, source-agnostic structural HTML, API-flag, and metadata safety signals.

Contains zero FastAPI/server imports and zero external site or brand names so it
can be unit-tested standalone and shared safely across transports and scrapers.
"""
from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
import re
from typing import Any
import unicodedata
from urllib.parse import urlsplit

from selectolax.lexbor import LexborHTMLParser


@dataclass(frozen=True)
class HtmlSafetySignal:
    is_nsfw: bool
    site_wide: bool
    reason: str


_RATING_VALUE_RE = re.compile(
    r"(?<![a-z0-9])(?:rta-5042-1996-1400-1577-rta|rta-5042|adult|mature|explicit|restricted|nc-17|18\+|r18|nsfw)(?![a-z0-9])",
    re.IGNORECASE,
)
_AGE_META_RE = re.compile(r"(?:^|[^0-9])(18|21)\+?|\badult\b", re.IGNORECASE)
_AGE_GATE_TITLE_RE = re.compile(
    r"(?:age\s+verification|age\s+gate|verify\s+your\s+age|are\s+you\s+(?:over\s+)?18|"
    r"18\+\s*only|adult\s+content\s+warning|must\s+be\s+(?:at\s+least\s+)?18|"
    r"verificação\s+de\s+idade|maior\s+de\s+18|conteúdo\s+adulto)",
    re.IGNORECASE,
)
_AGE_GATE_BODY_RE = re.compile(
    r"(?:you\s+must\s+be\s+(?:at\s+least\s+)?(?:18|21)\s+(?:years?\s+old|or\s+older)|"
    r"this\s+(?:website|site|page)\s+contains\s+adult\s+(?:material|content)|"
    r"i\s+am\s+(?:over\s+)?18|confirm\s+you\s+are\s+(?:over\s+)?18|"
    r"declaro\s+ter\s+mais\s+de\s+18\s+anos|conteúdo\s+destinado\s+a\s+maiores\s+de\s+18)",
    re.IGNORECASE,
)
_AGE_CLASS_RE = re.compile(r"(?:^|[\s_-])(?:age-?verify|age-?gate|over18|adult-?warning)(?:$|[\s_-])", re.IGNORECASE)
_RTA_LINK_RE = re.compile(r"(?:rtalabel\.org|asacp\.org)", re.IGNORECASE)

_STRONG_EXPLICIT_RE = re.compile(
    r"(?<![a-z0-9])(?:"
    r"nsfw|r18|18\+|\+18|rta-5042|"
    r"porn|porno|pornography|pornographic|pornstar|pornstars|"
    r"hentai|ecchi|xxx|nudes|nudity|nudism|"
    r"explicit|uncensored|hardcore|erotica|erotic|"
    r"bdsm|fetish|sextape|sex\s+tape|camgirl|camshow|"
    r"(?:huge|big|giant|massive|monster|enormous|thick)\s+(?:cock|cocks|dick|dicks)|"
    r"(?:suck|sucks|sucking)\s+(?:a\s+)?(?:huge\s+|big\s+)?(?:cock|cocks|dick|dicks)|cock\s*suck(?:er|ing)?|"
    r"getting\s+fucked|gets?\s+fucked|fucked\s+by|fuck\s+fest|rough\s+sex|ass\s+to\s+mouth|"
    r"piss(?:ed|ing)\s+on|piss\s+my\s+ass|golden\s+shower|watersports|"
    r"anal|anals|anal\s+gape|double\s+anal|double\s+penetration|interracial\s+sex|"
    r"blowjob|blowjobs|deepthroat|deepthroats|deepthroating|"
    r"creampie|creampies|cumshot|cumshots|cum\s+(?:sluts?|loving|shots?)|gangbang|gangbangs|"
    r"threesome|threesomes|foursome|orgy|orgies|milf|milfs|pawg|pawgs|"
    r"stepsis|fappening|"
    r"bukkake|handjob|handjobs|footjob|footjobs|titjob|titjobs|rimjob|rimjobs|"
    r"cunnilingus|fellatio|dildo|dildos|vibrator|masturbate|masturbating|masturbation|"
    r"butthole|buttholes|asshole|assholes|pussy|pussies|cunt|cunts|"
    r"boquete|boquetes|buceta|bucetas|xoxota|xereca|putaria|suruba|surubas|"
    r"gozada|gozadas|gozando|fodido|fodida|fodendo|foder|transando|"
    r"dando\s+o\s+cu|pau\s+na\s+bunda|paus?\s+enormes?|buracos?\s+de\s+pau|tetuda|tetudas|"
    r"garganta\s+profunda|sexo\s+anal|sexo\s+oral|pau\s+grande|"
    r"follando|cogiendo|mamada|mamadas|verga|cono|putas|"
    r"sem\s+censura|somente\s+adultos|proibido\s+para\s+menores"
    r")(?![a-z0-9])|"
    r"(?<![а-яё])(?:анал|анала|ануса|порно|минет|ебля)(?![а-яё])",
    re.IGNORECASE,
)
_MODERATE_SIGNAL_RE = re.compile(
    r"(?<![a-z0-9])(?:"
    r"adult|mature|nude|lewd|boudoir|lingerie|sensual|uncut|unrated|adulto|adulta|proibido|"
    r"ass|tits|tit|boobs|boob|babe|babes|busty|bimbo|bimbos|bbc|horny|tight|stretched|pounded|pounding|"
    r"gape|gaping|fuck|fucks|fucked|fucking|cock|cocks|dick|dicks|penis|onlyfans|"
    r"bunda|bundao|gostosa|tesao|pelada|pelado|safada|safado|rabuda|peituda|socada|socando|engolir|engolindo|"
    r"analisado|analisada|analized|"
    r"stripper|striptease|orgasm|orgasmo|submissive|dominatrix|panties|calcinha|"
    r"cum|cumming|squirting|squirt"
    r")(?![a-z0-9])",
    re.IGNORECASE,
)


def _normalize_heuristic_text(raw: str) -> str:
    """Fold diacritics, split CamelCase tokens, and replace punctuation with spaces."""
    nfkd = unicodedata.normalize("NFKD", raw)
    stripped = "".join(ch for ch in nfkd if not unicodedata.combining(ch))
    split = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", stripped)
    split = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", split)
    # Preserve only complete age markers; other plus signs remain separators.
    parts = re.split(r"((?<![a-zA-Z0-9])(?:18\+|\+18)(?![a-zA-Z0-9]))", split)
    return "".join(
        part if index % 2 else re.sub(r"[/_\-.+|()\[\]{}:;,!?@#$%^&*=~]+", " ", part)
        for index, part in enumerate(parts)
    ).strip()


def _is_site_root(url: str) -> bool:
    if not url:
        return True
    try:
        path = (urlsplit(url).path or "").strip("/")
        return path == ""
    except ValueError:
        return False


def _inspect_json_ld_node(node: Any) -> str | None:
    if isinstance(node, list):
        for item in node:
            found = _inspect_json_ld_node(item)
            if found:
                return found
        return None
    if not isinstance(node, dict):
        return None

    fam = node.get("isFamilyFriendly")
    if fam is False or (isinstance(fam, str) and fam.strip().lower() == "false"):
        return "jsonld_not_family_friendly"

    cr = node.get("contentRating")
    if isinstance(cr, str) and _RATING_VALUE_RE.search(cr):
        return "jsonld_content_rating"

    graph = node.get("@graph")
    if graph is not None:
        found = _inspect_json_ld_node(graph)
        if found:
            return found

    for val in node.values():
        if isinstance(val, (dict, list)):
            found = _inspect_json_ld_node(val)
            if found:
                return found
    return None


def inspect_html_safety(
    html: str,
    headers: dict[str, str] | None = None,
    url: str = "",
) -> HtmlSafetySignal:
    """Inspect HTTP headers and HTML/JSON-LD/DOM structure for adult/age-gate markers."""
    if headers:
        for k, v in headers.items():
            kl = str(k or "").strip().lower()
            if kl in ("rating", "x-content-rating", "content-rating", "x-adult"):
                val = str(v or "").strip()
                if val.lower() in ("1", "true", "yes") or _RATING_VALUE_RE.search(val):
                    return HtmlSafetySignal(is_nsfw=True, site_wide=True, reason="header_rating")

    raw = (html or "")[:512_000]
    if not raw.strip():
        return HtmlSafetySignal(is_nsfw=False, site_wide=False, reason="empty")

    try:
        tree = LexborHTMLParser(raw)
    except Exception:
        tree = None

    if tree is not None:
        for meta in tree.css("meta"):
            attrs = meta.attributes
            name = str(attrs.get("name") or attrs.get("property") or attrs.get("http-equiv") or "").strip().lower()
            content = str(attrs.get("content") or "").strip()
            if not content:
                continue
            if name in ("rating", "rta", "content-rating", "classification", "adult"):
                if _RATING_VALUE_RE.search(content):
                    reason = "html_rta_meta" if "rta" in content.lower() else "html_rating_meta"
                    return HtmlSafetySignal(is_nsfw=True, site_wide=True, reason=reason)
            if name in ("og:restrictions:age", "age", "minimum-age"):
                if _AGE_META_RE.search(content):
                    return HtmlSafetySignal(is_nsfw=True, site_wide=True, reason="html_age_meta")

        for link in tree.css("a[href]"):
            href = str(link.attributes.get("href") or "")
            if _RTA_LINK_RE.search(href):
                return HtmlSafetySignal(is_nsfw=True, site_wide=True, reason="html_rta_link")

        for script in tree.css('script[type="application/ld+json"]'):
            text = (script.text() or "").strip()
            if not text:
                continue
            try:
                parsed = json.loads(text)
            except Exception:
                continue
            reason = _inspect_json_ld_node(parsed)
            if reason:
                return HtmlSafetySignal(is_nsfw=True, site_wide=_is_site_root(url), reason=reason)

        title_node = tree.css_first("title")
        title_text = (title_node.text() if title_node else "") or ""
        if _AGE_GATE_TITLE_RE.search(title_text):
            return HtmlSafetySignal(is_nsfw=True, site_wide=True, reason="html_age_gate")

        for root_el in (tree.css_first("html"), tree.css_first("body")):
            if root_el is not None:
                cls = str(root_el.attributes.get("class") or "")
                el_id = str(root_el.attributes.get("id") or "")
                if _AGE_CLASS_RE.search(cls) or _AGE_CLASS_RE.search(el_id):
                    return HtmlSafetySignal(is_nsfw=True, site_wide=True, reason="html_age_gate_class")

        for node in tree.css("h1, h2, form, [role='dialog'], [class*='age'], [id*='age'], [class*='disclaimer'], [class*='modal']"):
            txt = (node.text(separator=" ", strip=True) or "")[:400]
            if txt and (_AGE_GATE_TITLE_RE.search(txt) or _AGE_GATE_BODY_RE.search(txt)):
                return HtmlSafetySignal(is_nsfw=True, site_wide=True, reason="html_age_gate_dom")

    if _AGE_GATE_TITLE_RE.search(raw[:4096]):
        return HtmlSafetySignal(is_nsfw=True, site_wide=True, reason="html_age_gate")

    return HtmlSafetySignal(is_nsfw=False, site_wide=False, reason="safe")


def inspect_platform_item_flags(item: dict[str, Any]) -> tuple[bool, str]:
    """Detect native NSFW/sensitive/age-restricted flags on mixed-platform item payloads."""
    if not isinstance(item, dict):
        return False, "safe"

    for key in (
        "isSensitive",
        "possibly_sensitive",
        "possiblySensitive",
        "is_sensitive",
        "sensitive",
        "nsfw",
        "is_nsfw",
        "isNsfw",
        "is_mature",
        "isMature",
        "is_adult",
        "isAdult",
        "adult",
    ):
        val = item.get(key)
        if val is True or (isinstance(val, str) and val.strip().lower() == "true"):
            return True, f"platform_flag_{key}"

    warn = item.get("sensitive_media_warning") or item.get("sensitiveMediaWarning")
    if isinstance(warn, (list, dict)) and len(warn) > 0:
        return True, "platform_flag_sensitive_media_warning"
    if warn is True:
        return True, "platform_flag_sensitive_media_warning"

    vis = item.get("media_visibility_results")
    if isinstance(vis, dict) and str(vis.get("blurred_image_interstitial") or vis.get("action") or "").strip():
        return True, "platform_flag_media_visibility"

    age_limit = item.get("age_limit")
    if age_limit is None:
        age_limit = item.get("ageLimit")
    try:
        if age_limit is not None and float(age_limit) >= 18:
            return True, "platform_flag_age_limit"
    except (TypeError, ValueError):
        pass

    cr = item.get("contentRating") or item.get("content_rating") or item.get("rating")
    if isinstance(cr, str) and _RATING_VALUE_RE.search(cr):
        return True, "platform_flag_item_rating"

    return False, "safe"


def score_metadata_heuristics(
    *,
    url: str = "",
    title: str = "",
    tags: list[str] | None = None,
    folder: str = "",
    category: str = "",
    filename: str = "",
    rel_path: str = "",
) -> tuple[bool, str]:
    """Word-boundary heuristic scorer for unattributed metadata, titles, tags, and paths."""
    chunks: list[str] = []
    if url:
        try:
            parts = urlsplit(url)
            chunks.append(f"{parts.path} {parts.query}")
        except ValueError:
            chunks.append(url)
    rel_stem = Path(rel_path).stem if rel_path else ""
    file_stem = Path(filename).stem if filename else ""
    for field_val in (title, folder, category, file_stem, rel_stem):
        if field_val:
            chunks.append(str(field_val))
    if tags:
        chunks.extend(str(t) for t in tags if t)

    combined = " ".join(chunks)
    if not combined.strip():
        return False, "safe"

    normalized = _normalize_heuristic_text(combined)
    if not normalized:
        return False, "safe"

    if _STRONG_EXPLICIT_RE.search(normalized):
        return True, "heuristic_explicit"

    moderate_hits = set(m.group(0).lower() for m in _MODERATE_SIGNAL_RE.finditer(normalized))
    if len(moderate_hits) >= 2:
        return True, "heuristic_combined"

    return False, "safe"
