"""Publication-date enrichment for already verified PortalGrid profile videos.

Search is an optimization, never a discovery source: only exact case-sensitive
IDs from the requested profile page are accepted. Missing IDs use the official
ID method. No credentials, media, disk cache or library writes.
"""
import asyncio
from datetime import datetime, timedelta, timezone, tzinfo
from email.utils import parsedate_to_datetime
import json
import logging
import re
from urllib.parse import urlencode, urlsplit, urlunsplit
import weakref
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpcore
import httpx
from selectolax.lexbor import LexborHTMLParser
from .profile_hub_providers import match_ytdlp_video_id

from src.core.network_profiles import get_enrichment_api_url
from .media_dates_cache import get_media_dates_cache
from .profile_directory_transport import DirectoryFetchError, REQUEST_TIMEOUT, _read_bounded_listing
from .profile_hub_execution import https_url

logger = logging.getLogger(__name__)

class _EuropeBerlinTZ(tzinfo):
    """Pure-Python EU CET/CEST fallback when system/tzdata lacks Europe/Berlin."""

    _CET = timedelta(hours=1)
    _CEST = timedelta(hours=2)
    _ZERO = timedelta(0)

    @staticmethod
    def _last_sunday(year: int, month: int) -> int:
        last_day = datetime(year, month, 31)
        return 31 - ((last_day.weekday() + 1) % 7)

    def _is_dst(self, dt: datetime) -> bool:
        naive = dt.replace(tzinfo=None)
        year = naive.year
        spring = datetime(year, 3, self._last_sunday(year, 3), 2, 0, 0)
        spring_end = spring + timedelta(hours=1)
        if spring <= naive < spring_end:
            return dt.fold == 1
        autumn = datetime(year, 10, self._last_sunday(year, 10), 2, 0, 0)
        autumn_end = autumn + timedelta(hours=1)
        if autumn <= naive < autumn_end:
            return dt.fold == 0
        return spring_end <= naive < autumn

    def utcoffset(self, dt: datetime | None) -> timedelta | None:
        if dt is None:
            return None
        return self._CEST if self._is_dst(dt) else self._CET

    def dst(self, dt: datetime | None) -> timedelta | None:
        if dt is None:
            return None
        return self._CET if self._is_dst(dt) else self._ZERO

    def tzname(self, dt: datetime | None) -> str | None:
        if dt is None:
            return None
        return "CEST" if self._is_dst(dt) else "CET"

    def fromutc(self, dt: datetime) -> datetime:
        naive = dt.replace(tzinfo=None)
        year = naive.year
        spring_utc = datetime(year, 3, self._last_sunday(year, 3), 1, 0, 0)
        autumn_utc = datetime(year, 10, self._last_sunday(year, 10), 1, 0, 0)
        if spring_utc <= naive < autumn_utc:
            return (naive + self._CEST).replace(tzinfo=self, fold=0)
        fold = 1 if autumn_utc <= naive < autumn_utc + timedelta(hours=1) else 0
        return (naive + self._CET).replace(tzinfo=self, fold=fold)


def _load_berlin_tz() -> tzinfo:
    try:
        return ZoneInfo("Europe/Berlin")
    except (ZoneInfoNotFoundError, Exception):
        return _EuropeBerlinTZ()


_BERLIN_TZ = _load_berlin_tz()

# Official API protocol bound: provider /api/v2/ . This does not
# limit the profile catalog; only one already-discovered page is enriched.
PORTAL_GRID_API_MAX_PAGE_SIZE = 1000
# Reserve source/network capacity for playback and comments rather than issuing
# one metadata request per card simultaneously. Shared across requests per loop.
PUBLICATION_REQUEST_CONCURRENCY = 2
PORTAL_TUBE_DATE_LOOKUP_LIMIT = 12
PORTAL_TUBE_DATE_CONCURRENCY = 3
PORTAL_TUBE_DATE_TIMEOUT = 8.0
PORTAL_TUBE_MIN_VALID_YEAR = 2005
_limits = weakref.WeakKeyDictionary()


def video_identity(url):
    return match_ytdlp_video_id(url)


def normalize_portal_grid_added_to_utc(raw: str) -> dict[str, str]:
    """Normalize naive Europe/Berlin (CET/CEST) API v2 timestamp to UTC ISO-8601 safely across DST."""
    naive = datetime.strptime(raw, '%Y-%m-%d %H:%M:%S')
    day_str = naive.date().isoformat()
    # Midnight timestamps indicate date-only precision
    if naive.hour == 0 and naive.minute == 0 and naive.second == 0:
        return {'day': day_str, 'raw': raw, 'published_at': day_str, 'precision': 'day'}
    dt_f0 = naive.replace(tzinfo=_BERLIN_TZ, fold=0)
    dt_f1 = naive.replace(tzinfo=_BERLIN_TZ, fold=1)
    utc0 = dt_f0.astimezone(timezone.utc)
    utc1 = dt_f1.astimezone(timezone.utc)
    if utc0 != utc1:
        # Ambiguous autumn DST overlap: preserve confirmed calendar day instead of guessing hour
        return {'day': day_str, 'raw': raw, 'published_at': day_str, 'precision': 'day'}
    return {
        'day': day_str,
        'raw': raw,
        'published_at': utc0.strftime('%Y-%m-%dT%H:%M:%SZ'),
        'precision': 'exact',
    }


def publication_record(record, requested):
    """Normalize provider API datetime (CET/CEST -> UTC ISO-8601) preserving exact DST honesty."""
    if not isinstance(record, dict):
        return None
    identity = record.get('id')
    if not isinstance(identity, str) or identity not in requested or video_identity(record.get('url')) != identity:
        return None
    raw = record.get('added')
    if not isinstance(raw, str):
        return None
    try:
        normalized = normalize_portal_grid_added_to_utc(raw.strip())
    except ValueError:
        return None
    return identity, normalized


def _cache_get_dates_sync(urls):
    if not urls:
        return {}
    try:
        return get_media_dates_cache().get_cached_dates(urls)
    except Exception as exc:
        logger.warning("media_dates_cache_read_failed count=%d err=%r", len(urls), exc)
        return {}


def _cache_upsert_date_sync(url, provider, published_at, date_precision, date_source, status='ok'):
    if not url:
        return None
    try:
        return get_media_dates_cache().upsert_media_date(
            url=url,
            provider=provider or 'unknown',
            published_at=published_at,
            date_precision=date_precision,
            date_source=date_source,
            status=status,
        )
    except Exception as exc:
        logger.warning("media_dates_cache_upsert_failed url=%s err=%r", url, exc)
        return None


def _apply_cached_date_to_video(video, cached_entry):
    if not isinstance(cached_entry, dict) or cached_entry.get('status') != 'ok':
        return False
    pub = cached_entry.get('published_at')
    prec = str(cached_entry.get('date_precision') or 'unknown')
    if not isinstance(pub, str) or not pub.strip() or prec not in ('exact', 'day'):
        return False
    value = pub.strip()[:10] if prec == 'day' else pub.strip()
    video['uploadedAt'] = value
    video['timeAgo'] = value
    video['publishedAt'] = value
    video['publicationDateRaw'] = pub.strip()
    if prec == 'day':
        video['publicationDatePrecision'] = 'day'
    else:
        video['publicationDatePrecision'] = 'exact'
    return True


def read_cached_watch_upload_date_sync(url: str) -> str | None:
    """Fail-open read-through lookup of a verified publication date for watch endpoints."""
    if not isinstance(url, str) or not url.strip():
        return None
    hits = _cache_get_dates_sync([url])
    row = hits.get(url)
    if not isinstance(row, dict) or row.get('status') != 'ok':
        return None
    pub = row.get('published_at')
    prec = str(row.get('date_precision') or 'unknown')
    if not isinstance(pub, str) or not pub.strip() or prec not in ('exact', 'day'):
        return None
    return pub.strip()[:10] if prec == 'day' else pub.strip()


def persist_watch_upload_date_sync(
    url: str,
    raw_upload_date: str | None,
    *,
    date_source: str = 'json_ld',
    provider: str | None = None,
) -> str | None:
    """Validate, normalize, and persist a watch-page upload_date (fail-open, never poisons cache)."""
    if not isinstance(url, str) or not url.strip():
        return None
    if not isinstance(raw_upload_date, str) or not raw_upload_date.strip():
        return None
    parsed = _parse_portal_tube_date_candidate(raw_upload_date)
    if parsed is None:
        return None
    resolved_provider = (provider or (urlsplit(url).hostname or 'unknown')).lower()
    precision = 'day' if parsed.get('precision') == 'day' else 'exact'
    _cache_upsert_date_sync(
        url=url,
        provider=resolved_provider,
        published_at=parsed['value'],
        date_precision=precision,
        date_source=date_source,
        status='ok',
    )
    return parsed['value']


async def enrich_video_portal_publication_dates(profile, client, desc, known_video_urls=()):
    """Enrich video publication dates for VideoPortalDescriptor items using bounded JSON-LD watch lookups."""
    from .video_portal_engine import canonicalize_portal_url, extract_portal_video_id

    videos = profile.get('canonical_videos') or []
    known = set()
    for url in known_video_urls:
        vid = extract_portal_video_id(str(url or ''), desc)
        if vid:
            known.add(vid)

    candidates = []
    skipped_known = 0
    for video in videos:
        raw_url = video.get('originalUrl') or ''
        canon = canonicalize_portal_url(raw_url, desc)
        vid = extract_portal_video_id(canon, desc)
        if not canon or not vid:
            continue
        if vid in known:
            skipped_known += 1
            continue
        existing = _parse_portal_tube_date_candidate(video.get('uploadedAt') or video.get('timeAgo') or '')
        if existing is not None:
            continue
        candidates.append((vid, canon, video))

    cache_hits = await asyncio.to_thread(_cache_get_dates_sync, [c[1] for c in candidates]) if candidates else {}
    observed = {}
    remaining = []
    for vid, canon, video in candidates:
        row = cache_hits.get(canon)
        if row is not None:
            if row.get('status') == 'ok' and _apply_cached_date_to_video(video, row):
                observed[vid] = {
                    'raw': str(row.get('published_at') or ''),
                    'value': video['uploadedAt'],
                    'precision': 'day' if row.get('date_precision') == 'day' else None,
                }
                continue
            if row.get('status') != 'ok':
                continue
        remaining.append((vid, canon, video))

    targets = remaining[:PORTAL_TUBE_DATE_LOOKUP_LIMIT]
    fetched_observed = {}
    if targets:
        pending = iter(targets)

        async def worker():
            for vid, canon, _ in pending:
                try:
                    resp = await client.get(canon, headers=desc.default_headers(canon))
                    resp.raise_for_status()
                    parsed = extract_portal_tube_publication_date(resp.text)
                    if parsed is not None:
                        fetched_observed[vid] = (canon, parsed)
                except (
                    ValueError,
                    httpx.HTTPError,
                    httpcore.NetworkError,
                    httpcore.ProtocolError,
                    httpcore.TimeoutException,
                    DirectoryFetchError,
                    OSError,
                    TimeoutError,
                ):
                    continue

        try:
            async with asyncio.timeout(PORTAL_TUBE_DATE_TIMEOUT):
                worker_count = min(PORTAL_TUBE_DATE_CONCURRENCY, len(targets))
                await asyncio.gather(*(worker() for _ in range(worker_count)))
        except (
            ValueError,
            httpx.HTTPError,
            httpcore.NetworkError,
            httpcore.ProtocolError,
            httpcore.TimeoutException,
            DirectoryFetchError,
            OSError,
            TimeoutError,
        ):
            pass

    for vid, canon, video in targets:
        entry = fetched_observed.get(vid)
        if entry is None:
            continue
        _, parsed = entry
        observed[vid] = parsed
        video['uploadedAt'] = parsed['value']
        video['timeAgo'] = parsed['value']
        video['publicationDateRaw'] = parsed['raw']
        if parsed['precision'] == 'day':
            video['publicationDatePrecision'] = 'day'
        else:
            video['publicationDatePrecision'] = 'exact'
        await asyncio.to_thread(
            _cache_upsert_date_sync,
            canon,
            desc.id,
            parsed['value'],
            'day' if parsed['precision'] == 'day' else 'exact',
            'json_ld',
            'ok',
        )

    profile['publication_dates'] = {
        'source': desc.id,
        'attempted_count': len(targets),
        'observed_count': len(observed),
        'unresolved_count': max(0, len(remaining) - len(fetched_observed)),
        'skipped_client_known': skipped_known,
        'status': 'complete' if len(observed) == len(candidates) else 'partial',
    }


async def enrich_publication_dates(profile, client, known_video_urls=()):
    from .connector_registry import VideoPortalDescriptor, find_connector_for_url

    source_url = (profile or {}).get('source_url') or (profile or {}).get('profile_key') or ''
    if not source_url and (profile or {}).get('canonical_videos'):
        source_url = (profile['canonical_videos'][0] or {}).get('originalUrl') or ''
    vp_conn = find_connector_for_url(source_url)
    if isinstance(vp_conn, VideoPortalDescriptor):
        await enrich_video_portal_publication_dates(profile, client, vp_conn, known_video_urls=known_video_urls)
        return
    requested = {}
    unrecognized = 0
    for video in profile.get('canonical_videos', []):
        identity = video_identity(video.get('originalUrl'))
        if identity:
            requested[identity] = video['originalUrl']
        else:
            unrecognized += 1
    known = {identity for url in known_video_urls if (identity := video_identity(url)) in requested}
    needed = {identity:url for identity,url in requested.items() if identity not in known}
    diagnostics = {'source':'official_api', 'precision':'day', 'status':'retained',
                   'observed_count':0, 'skipped_client_known':len(known), 'unresolved_count':len(needed)+unrecognized,
                   'search_requests':0, 'id_requests':0}
    if not needed:
        if unrecognized:
            diagnostics['status'] = 'partial'
        profile['publication_dates'] = diagnostics
        return
    dates = {}
    ambiguous = set()
    slots = _limits.setdefault(asyncio.get_running_loop(), asyncio.Semaphore(PUBLICATION_REQUEST_CONCURRENCY))

    async def read(url, kind):
        async with slots:
            diagnostics[kind] += 1
            async with client.stream('GET', url, headers={'Accept':'application/json', 'Accept-Encoding':'identity'}) as response:
                response.raise_for_status()
                if response.headers.get('content-type','').split(';',1)[0] != 'application/json':
                    raise ValueError('Publication source did not return JSON')
                return json.loads(await _read_bounded_listing(response))

    def accept(record, expected_identity=None):
        if expected_identity is not None and (not isinstance(record,dict) or record.get('id') != expected_identity):
            return
        value = publication_record(record, needed)
        if value:
            if expected_identity is None:
                if value[0] in ambiguous:
                    return
                if value[0] in dates and dates[value[0]] != value[1]:
                    del dates[value[0]]
                    ambiguous.add(value[0])
                    return
            else:
                ambiguous.discard(value[0])
            dates[value[0]] = value[1]

    try:
        # This is a work deadline for the whole metadata phase, including queue
        # waits, rather than a fresh timeout multiplied by every missing video.
        async with asyncio.timeout(REQUEST_TIMEOUT):
            allow_id_fallback = True
            if len(needed) > 1 and profile.get('name'):
                first = next(iter(needed))
                api = urlsplit(get_enrichment_api_url(first, requested[first]))
                search = urlunsplit((api.scheme, api.netloc, api.path.removesuffix('id/')+'search/',
                    urlencode({'query':profile['name'], 'per_page':min(len(requested),PORTAL_GRID_API_MAX_PAGE_SIZE),
                               'order':'latest', 'gay':1, 'lq':1, 'format':'json'}), ''))
                try:
                    batch = await read(search, 'search_requests')
                    if not isinstance(batch, dict) or not isinstance(batch.get('videos'), list):
                        raise ValueError('Invalid publication search response')
                    for record in batch['videos']:
                        accept(record)
                except httpx.HTTPStatusError as error:
                    # Do not turn a provider overload/rate-limit response into
                    # a burst of per-ID requests. Other search failures can
                    # still use the independent official ID method.
                    allow_id_fallback = error.response.status_code not in (429,503)
                except (ValueError, httpx.HTTPError, httpcore.NetworkError, httpcore.ProtocolError,
                        httpcore.TimeoutException, DirectoryFetchError, OSError):
                    pass

            async def missing(identity, url):
                accept(await read(get_enrichment_api_url(identity,url), 'id_requests'), identity)
            pending = iter((identity,url) for identity,url in needed.items() if identity not in dates)
            async def worker():
                for identity,url in pending:
                    try:
                        await missing(identity,url)
                    except (ValueError, httpx.HTTPError, httpcore.NetworkError, httpcore.ProtocolError,
                            httpcore.TimeoutException, DirectoryFetchError, OSError, TimeoutError):
                        continue
            # A fixed worker set avoids allocating one waiting task per card.
            # The outer deadline cancels workers and retains completed dates.
            if allow_id_fallback:
                await asyncio.gather(*(worker() for _ in range(PUBLICATION_REQUEST_CONCURRENCY)))
    except (ValueError, httpx.HTTPError, httpcore.NetworkError, httpcore.ProtocolError,
            httpcore.TimeoutException, DirectoryFetchError, OSError, TimeoutError):
        pass

    for video in profile.get('canonical_videos', []):
        value = dates.get(video_identity(video.get('originalUrl')))
        if value:
            prec = value.get('precision') or 'day'
            pub_iso = value.get('published_at') or value['day']
            video.update(uploadedAt=value['day'], timeAgo=value['day'],
                         publishedAt=pub_iso,
                         publicationDateRaw=value['raw'], publicationDatePrecision=prec)
            if video.get('originalUrl'):
                await asyncio.to_thread(
                    _cache_upsert_date_sync,
                    video['originalUrl'],
                    'portal_grid',
                    pub_iso,
                    prec,
                    'api_v2',
                    'ok',
                )
    diagnostics.update(observed_count=len(dates), unresolved_count=len(needed)-len(dates)+unrecognized,
                       status='complete' if len(dates)==len(needed) and not unrecognized else 'partial')
    profile['publication_dates'] = diagnostics


def portal_tube_video_identity(url):
    if not isinstance(url, str) or not url.strip():
        return None
    try:
        safe = https_url(url.strip())
    except ValueError:
        return None
    from .profile_hub_comment_sources import PortalTubeCommentsSource
    identity = PortalTubeCommentsSource.match_watch_identity(safe)
    if not identity:
        return None
    host = urlsplit(safe).netloc
    return identity, f'https://{host}/view_video.php?viewkey={identity}'


_YT_DATE_PREFIX_RE = re.compile(
    r'^(?:premiered|streamed live on|published on|uploaded on|scheduled for|'
    r'estreou em|publicado em|transmitido ao vivo em|ao vivo em|enviado em|estreia em)\s+',
    re.IGNORECASE,
)

_EN_MONTHS = {
    'jan': 1, 'january': 1,
    'feb': 2, 'february': 2,
    'mar': 3, 'march': 3,
    'apr': 4, 'april': 4,
    'may': 5,
    'jun': 6, 'june': 6,
    'jul': 7, 'july': 7,
    'aug': 8, 'august': 8,
    'sep': 9, 'sept': 9, 'september': 9,
    'oct': 10, 'october': 10,
    'nov': 11, 'november': 11,
    'dec': 12, 'december': 12,
}

_PT_MONTHS = {
    'jan': 1, 'janeiro': 1,
    'fev': 2, 'fevereiro': 2,
    'mar': 3, 'março': 3, 'marco': 3,
    'abr': 4, 'abril': 4,
    'mai': 5, 'maio': 5,
    'jun': 6, 'junho': 6,
    'jul': 7, 'julho': 7,
    'ago': 8, 'agosto': 8,
    'set': 9, 'setembro': 9,
    'out': 10, 'outubro': 10,
    'nov': 11, 'novembro': 11,
    'dez': 12, 'dezembro': 12,
}

_EN_MDY_RE = re.compile(r'^([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$')
_EN_DMY_RE = re.compile(r'^(\d{1,2})\s+([A-Za-z]+)\.?\s+(\d{4})$')
_PT_DMY_RE = re.compile(r'^(\d{1,2})\s+(?:de\s+)?([A-Za-zçÇ]+)\.?\s+(?:de\s+)?(\d{4})$', re.IGNORECASE)
_RFC2822_HINT_RE = re.compile(
    r'^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+)?\d{1,2}\s+'
    r'(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{4}\s+\d{2}:\d{2}',
    re.IGNORECASE,
)


def _validate_calendar_day(year: int, month: int, day: int, raw: str, ref_now: datetime):
    try:
        parsed_day = datetime(year, month, day, tzinfo=timezone.utc)
    except ValueError:
        return None
    if parsed_day.year < PORTAL_TUBE_MIN_VALID_YEAR or parsed_day.date() > (ref_now + timedelta(days=1)).date():
        return None
    day_str = parsed_day.strftime('%Y-%m-%d')
    return {'raw': raw, 'value': day_str, 'precision': 'day'}


def _parse_youtube_date_text(raw, *, now=None):
    """Parse YouTube videoPrimaryInfoRenderer.dateText strings in EN and PT-BR."""
    if not isinstance(raw, str):
        return None
    cleaned = ' '.join(raw.split()).strip()
    if not cleaned:
        return None
    ref_now = now or datetime.now(timezone.utc)
    if ref_now.tzinfo is None:
        ref_now = ref_now.replace(tzinfo=timezone.utc)

    body = _YT_DATE_PREFIX_RE.sub('', cleaned).strip()
    if not body:
        return None

    m_mdy = _EN_MDY_RE.fullmatch(body)
    if m_mdy:
        month = _EN_MONTHS.get(m_mdy.group(1).lower())
        if month:
            return _validate_calendar_day(int(m_mdy.group(3)), month, int(m_mdy.group(2)), cleaned, ref_now)

    m_dmy_en = _EN_DMY_RE.fullmatch(body)
    if m_dmy_en:
        month = _EN_MONTHS.get(m_dmy_en.group(2).lower())
        if month:
            return _validate_calendar_day(int(m_dmy_en.group(3)), month, int(m_dmy_en.group(1)), cleaned, ref_now)

    m_dmy_pt = _PT_DMY_RE.fullmatch(body)
    if m_dmy_pt:
        month = _PT_MONTHS.get(m_dmy_pt.group(2).lower())
        if month:
            return _validate_calendar_day(int(m_dmy_pt.group(3)), month, int(m_dmy_pt.group(1)), cleaned, ref_now)

    return None


def _parse_portal_tube_date_candidate(raw, *, now=None):
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    if not cleaned:
        return None
    ref_now = now or datetime.now(timezone.utc)
    if ref_now.tzinfo is None:
        ref_now = ref_now.replace(tzinfo=timezone.utc)

    date_only = re.fullmatch(r'(\d{4})-(\d{2})-(\d{2})', cleaned)
    if date_only:
        return _validate_calendar_day(int(date_only.group(1)), int(date_only.group(2)), int(date_only.group(3)), cleaned, ref_now)

    compact_day = re.fullmatch(r'(\d{4})(\d{2})(\d{2})', cleaned)
    if compact_day:
        return _validate_calendar_day(int(compact_day.group(1)), int(compact_day.group(2)), int(compact_day.group(3)), cleaned, ref_now)

    iso_match = re.fullmatch(
        r'(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?',
        cleaned,
        re.IGNORECASE,
    )
    if iso_match:
        sec_part = iso_match.group(3) or '00'
        normalized = f'{iso_match.group(1)}T{iso_match.group(2)}:{sec_part}'
        tz_part = iso_match.group(4)
        if tz_part:
            tz_norm = tz_part.upper()
            if tz_norm != 'Z' and ':' not in tz_norm:
                tz_norm = f'{tz_norm[:3]}:{tz_norm[3:]}'
            normalized = f'{normalized}{tz_norm}'
        try:
            parsed_dt = datetime.fromisoformat(normalized)
        except ValueError:
            return None
        if parsed_dt.year < PORTAL_TUBE_MIN_VALID_YEAR:
            return None
        if parsed_dt.tzinfo is not None:
            utc_dt = parsed_dt.astimezone(timezone.utc)
            if utc_dt > ref_now + timedelta(days=1):
                return None
            return {'raw': cleaned, 'value': utc_dt.strftime('%Y-%m-%dT%H:%M:%SZ'), 'precision': None}
        # Naive timestamp without timezone: preserve confirmed calendar day only.
        day_str = parsed_dt.strftime('%Y-%m-%d')
        if parsed_dt.date() > (ref_now + timedelta(days=1)).date():
            return None
        return {'raw': cleaned, 'value': day_str, 'precision': 'day'}

    if _RFC2822_HINT_RE.match(cleaned):
        try:
            parsed_rfc = parsedate_to_datetime(cleaned)
        except (ValueError, TypeError, IndexError):
            parsed_rfc = None
        if parsed_rfc is not None and parsed_rfc.year >= PORTAL_TUBE_MIN_VALID_YEAR:
            if parsed_rfc.tzinfo is not None:
                utc_dt = parsed_rfc.astimezone(timezone.utc)
                if utc_dt <= ref_now + timedelta(days=1):
                    return {'raw': cleaned, 'value': utc_dt.strftime('%Y-%m-%dT%H:%M:%SZ'), 'precision': None}
            elif parsed_rfc.date() <= (ref_now + timedelta(days=1)).date():
                return {'raw': cleaned, 'value': parsed_rfc.strftime('%Y-%m-%d'), 'precision': 'day'}

    return _parse_youtube_date_text(cleaned, now=ref_now)


def _is_video_object_node(node):
    if not isinstance(node, dict):
        return False
    typ = node.get('@type')
    return typ == 'VideoObject' or (isinstance(typ, list) and 'VideoObject' in typ)


def _collect_json_ld_dates(node, video_dates, other_dates):
    if isinstance(node, list):
        for item in node:
            _collect_json_ld_dates(item, video_dates, other_dates)
        return
    if not isinstance(node, dict):
        return
    target = video_dates if _is_video_object_node(node) else other_dates
    for key in ('uploadDate', 'datePublished'):
        val = node.get(key)
        if isinstance(val, str):
            target.append(val)
    for nested_key in ('mainEntity', 'video', '@graph'):
        nested = node.get(nested_key)
        if nested is not None:
            _collect_json_ld_dates(nested, video_dates, other_dates)


def _iter_json_ld_dates(node):
    video_dates = []
    other_dates = []
    _collect_json_ld_dates(node, video_dates, other_dates)
    yield from video_dates
    yield from other_dates


def _resolve_watch_upload_date(raw_candidates, html=None, *, now=None):
    """Resolve and normalize a watch-page upload_date (strictly str | None, never int)."""
    for candidate in raw_candidates or ():
        if not isinstance(candidate, str) or not candidate.strip():
            continue
        parsed = _parse_portal_tube_date_candidate(candidate, now=now)
        if parsed is not None and isinstance(parsed.get('value'), str):
            return parsed['value']
    if isinstance(html, str) and html:
        parsed_html = extract_portal_tube_publication_date(html, now=now)
        if parsed_html is not None and isinstance(parsed_html.get('value'), str):
            return parsed_html['value']
    return None


def extract_portal_tube_publication_date(html: str, *, now=None):
    if not isinstance(html, str) or not html:
        return None
    tree = LexborHTMLParser(html)
    for script in tree.css('script[type="application/ld+json"]'):
        body = (script.text() or '').strip()
        if not body:
            continue
        try:
            payload = json.loads(body)
        except (ValueError, TypeError):
            continue
        for candidate in _iter_json_ld_dates(payload):
            parsed = _parse_portal_tube_date_candidate(candidate, now=now)
            if parsed is not None:
                return parsed
    for selector in (
        'meta[property="video:release_date"]',
        'meta[property="article:published_time"]',
        'meta[itemprop="uploadDate"]',
        'meta[itemprop="datePublished"]',
        'meta[name="upload_date"]',
    ):
        node = tree.css_first(selector)
        if node is None:
            continue
        parsed = _parse_portal_tube_date_candidate(node.attributes.get('content'), now=now)
        if parsed is not None:
            return parsed
    return None


_EXCLUDED_TIME_TAGS = frozenset({'nav', 'header', 'footer', 'aside'})
_EXCLUDED_TIME_TOKENS = (
    'comment', 'reply', 'related', 'recommend', 'sidebar',
    'breadcrumb', 'navbar', 'header', 'footer', 'menu',
)


def _is_excluded_time_node(node) -> bool:
    anc = node.parent
    while anc is not None:
        tag = (anc.tag or '').lower()
        if tag in _EXCLUDED_TIME_TAGS:
            return True
        el_id = (anc.attributes.get('id') or '').lower()
        el_cls = (anc.attributes.get('class') or '').lower()
        if el_id or el_cls:
            combined = f'{el_id} {el_cls}'
            if any(tok in combined for tok in _EXCLUDED_TIME_TOKENS):
                return True
        anc = anc.parent
    return False


def extract_generic_item_publication_date(html: str, *, now=None):
    """Extract verified publication date from any video, gallery, forum, or article HTML document."""
    parsed = extract_portal_tube_publication_date(html, now=now)
    if parsed is not None:
        return parsed
    if not isinstance(html, str) or not html:
        return None
    tree = LexborHTMLParser(html)
    for time_node in tree.css('time[datetime]'):
        if _is_excluded_time_node(time_node):
            continue
        dt_attr = time_node.attributes.get('datetime')
        parsed_time = _parse_portal_tube_date_candidate(dt_attr, now=now)
        if parsed_time is not None:
            return parsed_time
    return None


async def enrich_portal_tube_publication_dates(profile, client, fetch_html, known_video_urls=()):
    videos = profile.get('canonical_videos') or []
    known = set()
    for url in known_video_urls:
        ident = portal_tube_video_identity(url)
        if ident is not None:
            known.add(ident[0])

    candidates = []
    skipped_known = 0
    for video in videos:
        ident = portal_tube_video_identity(video.get('originalUrl'))
        if ident is None:
            continue
        vid, canonical_url = ident
        if vid in known:
            skipped_known += 1
            continue
        existing = _parse_portal_tube_date_candidate(video.get('uploadedAt') or video.get('timeAgo') or '')
        if existing is not None:
            continue
        candidates.append((vid, canonical_url, video))

    cache_hits = await asyncio.to_thread(_cache_get_dates_sync, [c[1] for c in candidates]) if candidates else {}
    observed_ids = {}
    remaining = []
    for vid, canonical_url, video in candidates:
        row = cache_hits.get(canonical_url)
        if row is not None:
            if row.get('status') == 'ok' and _apply_cached_date_to_video(video, row):
                observed_ids[vid] = {
                    'raw': str(row.get('published_at') or ''),
                    'value': video['uploadedAt'],
                    'precision': 'day' if row.get('date_precision') == 'day' else None,
                }
                continue
            if row.get('status') != 'ok':
                continue
        remaining.append((vid, canonical_url, video))

    targets = remaining[:PORTAL_TUBE_DATE_LOOKUP_LIMIT]
    observed = {}
    if targets:
        pending = iter(targets)

        async def worker():
            for vid, canonical_url, _ in pending:
                try:
                    _, html = await fetch_html(canonical_url, 'portal_tube', client)
                except (
                    ValueError,
                    httpx.HTTPError,
                    httpcore.NetworkError,
                    httpcore.ProtocolError,
                    httpcore.TimeoutException,
                    DirectoryFetchError,
                    OSError,
                    TimeoutError,
                ):
                    continue
                parsed = extract_portal_tube_publication_date(html)
                if parsed is not None:
                    observed[canonical_url] = (vid, parsed)

        try:
            async with asyncio.timeout(PORTAL_TUBE_DATE_TIMEOUT):
                worker_count = min(PORTAL_TUBE_DATE_CONCURRENCY, len(targets))
                await asyncio.gather(*(worker() for _ in range(worker_count)))
        except (
            ValueError,
            httpx.HTTPError,
            httpcore.NetworkError,
            httpcore.ProtocolError,
            httpcore.TimeoutException,
            DirectoryFetchError,
            OSError,
            TimeoutError,
        ):
            pass

    for canonical_url, (vid, parsed) in observed.items():
        observed_ids[vid] = parsed
        await asyncio.to_thread(
            _cache_upsert_date_sync,
            canonical_url,
            'portal_tube',
            parsed['value'],
            'day' if parsed['precision'] == 'day' else 'exact',
            'json_ld',
            'ok',
        )

    for vid, canonical_url, video in targets:
        parsed = observed.get(canonical_url, (None, None))[1]
        if parsed is None:
            continue
        video['uploadedAt'] = parsed['value']
        video['timeAgo'] = parsed['value']
        video['publicationDateRaw'] = parsed['raw']
        if parsed['precision'] == 'day':
            video['publicationDatePrecision'] = 'day'
        else:
            video['publicationDatePrecision'] = 'exact'

    profile['publication_dates'] = {
        'source': 'portal_tube',
        'attempted_count': len(targets),
        'observed_count': len(observed_ids),
        'unresolved_count': max(0, len(remaining) - len(observed)),
        'skipped_client_known': skipped_known,
        'status': 'complete' if len(observed_ids) == len(candidates) else 'partial',
    }

