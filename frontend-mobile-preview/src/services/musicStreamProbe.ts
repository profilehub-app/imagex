/**
 * Shared stream status probe for Music Hub audio & video endpoints.
 *
 * Strictly distinguishes HTTP 503 + `X-ImageX-Stream-Error: stream_bot_check`
 * from timeouts, AbortError, slow network, buffering, HTTP 429, and generic 502s.
 */

export const NON_RETRYABLE_STREAM_ERRORS = new Set<string>([
  'stream_network_offline',
  'stream_rate_limited',
  'stream_bot_check',
  'stream_geo_blocked',
  'stream_age_restricted',
  'stream_private_or_members',
  'stream_premium_or_drm',
  'stream_track_unavailable',
  'stream_not_ready',
  'stream_identity_mismatch',
  'music_unclassified_in_safe_mode',
  'lan_token_required',
  'track_not_found',
  'invalid_stream_id',
  'stream_access_denied',
  'invalid_stream_url',
  'unsafe_stream_url',
  'stream_redirect_missing_location',
  'stream_too_many_redirects',
]);

export const KNOWN_STREAM_SERVER_ERRORS = new Set<string>([
  ...NON_RETRYABLE_STREAM_ERRORS,
  'stream_audio_unavailable',
  'stream_video_unavailable',
  'stream_url_expired',
  'stream_upstream_failed',
]);

export interface StreamProbeResult {
  httpStatus: number;
  /** Exact `X-ImageX-Stream-Error` header value when present and recognized. */
  streamError: string | null;
  /** Mapped UI/engine error code (never fabricated as `stream_bot_check`). */
  errorCode: string | null;
}

function isBrowserNetworkOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export function isMusicApiUrl(url: string): boolean {
  if (!url) return false;
  if (url.startsWith('/api/music/')) return true;
  try {
    const parsed = new URL(url, typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
    return parsed.pathname.startsWith('/api/music/');
  } catch {
    return false;
  }
}

function isCatalogMediaUrl(url: string): boolean {
  if (!url) return false;
  if (url.startsWith('/api/music/media/catalog/')) return true;
  try {
    const parsed = new URL(url, typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
    return parsed.pathname.startsWith('/api/music/media/catalog/');
  } catch {
    return false;
  }
}

/**
 * Returns true ONLY when the backend explicitly returned HTTP 503 AND
 * `X-ImageX-Stream-Error: stream_bot_check`.
 * NEVER returns true on timeout, AbortError, slow network, 429, or 502.
 */
export function isStrictBotCheckProbe(probe: StreamProbeResult | null | undefined): boolean {
  return Boolean(probe && probe.httpStatus === 503 && probe.streamError === 'stream_bot_check');
}

export async function probeStreamStatus(
  url: string,
  signal?: AbortSignal,
  timeoutMs = 2500,
): Promise<StreamProbeResult | null> {
  if (!isMusicApiUrl(url)) return null;
  const ctrl = new AbortController();
  const timeout = window.setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      cache: 'no-store',
      credentials: 'same-origin',
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const serverErr = (res.headers.get('X-ImageX-Stream-Error') || '').trim();
      if (
        res.status === 410 &&
        isCatalogMediaUrl(url) &&
        (serverErr === '' ||
          serverErr === 'catalog_cursor_expired' ||
          serverErr === 'catalog_binding_expired')
      ) {
        return {
          httpStatus: res.status,
          streamError: serverErr || null,
          errorCode: 'stream_url_expired',
        };
      }
      if (KNOWN_STREAM_SERVER_ERRORS.has(serverErr)) {
        return {
          httpStatus: res.status,
          streamError: serverErr,
          errorCode: serverErr,
        };
      }
      if (serverErr.startsWith('stream_upstream_status_')) {
        return {
          httpStatus: res.status,
          streamError: serverErr,
          errorCode: 'stream_upstream_failed',
        };
      }
      if (res.status === 429) {
        return { httpStatus: 429, streamError: null, errorCode: 'stream_rate_limited' };
      }
      if (res.status === 503) {
        return { httpStatus: 503, streamError: null, errorCode: 'stream_network_offline' };
      }
      if (res.status === 451) {
        return { httpStatus: 451, streamError: null, errorCode: 'stream_geo_blocked' };
      }
      if (res.status === 401) {
        return { httpStatus: 401, streamError: null, errorCode: 'lan_token_required' };
      }
      if (res.status === 403) {
        return { httpStatus: 403, streamError: null, errorCode: 'stream_access_denied' };
      }
      if (res.status === 404 || res.status === 410) {
        return { httpStatus: res.status, streamError: null, errorCode: 'stream_track_unavailable' };
      }
      if (res.status === 409) {
        return { httpStatus: 409, streamError: null, errorCode: 'stream_not_ready' };
      }
      if (res.status === 500 || res.status === 502 || res.status === 504) {
        return { httpStatus: res.status, streamError: null, errorCode: 'stream_upstream_failed' };
      }
      return { httpStatus: res.status, streamError: null, errorCode: null };
    }
    return { httpStatus: res.status, streamError: null, errorCode: null };
  } catch {
    return isBrowserNetworkOffline()
      ? { httpStatus: 0, streamError: null, errorCode: 'stream_network_offline' }
      : null;
  } finally {
    window.clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
  }
}
