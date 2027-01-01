import type { PlaybackDiagnostic } from './playbackDiagnostics';
import type { StreamQualityCandidate } from './videoPlayerCore';

export const STREAM_QUALITIES_TIMEOUT_MS = 28_000;

export interface VideoStreamQualitiesPayload<Q = StreamQualityCandidate> {
  qualities?: Q[];
  master_hls_url?: string | null;
  masterHlsUrl?: string | null;
  masterHls?: string | null;
  progressive_stream_url?: string | null;
  target_page?: string | null;
  is_hls?: boolean;
  current_height?: number | null;
  error?: string;
  stream_status?: string;
  diagnostic?: PlaybackDiagnostic | unknown;
}

export interface FetchVideoStreamQualitiesOptions<Q = StreamQualityCandidate> {
  targetUrl: string;
  referer?: string;
  force?: boolean;
  callerSignal?: AbortSignal;
  timeoutMs?: number;
  customFetcher?: (
    url: string,
    referer: string | undefined,
    signal: AbortSignal,
  ) => Promise<VideoStreamQualitiesPayload<Q> | null>;
  fetchImpl?: typeof fetch;
}

const CLOUDFLARE_SESSION_MARKERS = ['cloudflare', 'cf-challenge', 'cf-ray'] as const;

const isTextOrEmptyContentType = (ct: string): boolean =>
  ct === '' || ct.includes('text/html') || ct.includes('text/plain');

const hasCloudflareMarker = (body: string): boolean => {
  const lower = body.toLowerCase();
  return CLOUDFLARE_SESSION_MARKERS.some((marker) => lower.includes(marker));
};

const makeDiagnosticPayload = <Q = StreamQualityCandidate>(
  diagnostic: PlaybackDiagnostic,
): VideoStreamQualitiesPayload<Q> => ({
  qualities: [],
  diagnostic,
});

const TIMEOUT_SENTINEL = Symbol('stream_qualities_timeout');

function buildQualitiesUrl(targetUrl: string, referer?: string, force?: boolean): string {
  const cacheBust = force ? `&nocache=1&_t=${Date.now()}` : '';
  return `/api/video-stream-qualities?url=${encodeURIComponent(targetUrl)}&referer=${encodeURIComponent(
    referer || '',
  )}${cacheBust}`;
}

export async function fetchVideoStreamQualities<Q = StreamQualityCandidate>(
  options: FetchVideoStreamQualitiesOptions<Q>,
): Promise<VideoStreamQualitiesPayload<Q> | null> {
  const {
    targetUrl,
    referer,
    force,
    callerSignal,
    timeoutMs = STREAM_QUALITIES_TIMEOUT_MS,
    customFetcher,
    fetchImpl = typeof fetch === 'function' ? fetch : undefined,
  } = options;

  if (callerSignal?.aborted) return null;
  if (!customFetcher && typeof fetchImpl !== 'function') return null;

  const internalController = new AbortController();
  let timedOut = false;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const onCallerAbort = () => {
    internalController.abort();
  };

  if (callerSignal) {
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  const timeoutPromise = new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
    if (typeof globalThis.setTimeout === 'function') {
      timeoutId = globalThis.setTimeout(() => {
        timedOut = true;
        internalController.abort();
        resolve(TIMEOUT_SENTINEL);
      }, timeoutMs);
    }
  });

  const runRequest = async (): Promise<VideoStreamQualitiesPayload<Q> | null> => {
    if (customFetcher) {
      const data = await customFetcher(targetUrl, referer, internalController.signal);
      if (callerSignal?.aborted) return null;
      if (timedOut) {
        return makeDiagnosticPayload({ stage: 'resolution', code: 'resolution_timeout' });
      }
      if (data === null || data === undefined) return null;
      if (typeof data !== 'object' || Array.isArray(data)) {
        return makeDiagnosticPayload({ stage: 'resolution', code: 'request_failed' });
      }
      return data;
    }

    const endpoint = buildQualitiesUrl(targetUrl, referer, force);
    const res = await fetchImpl!(endpoint, { signal: internalController.signal });
    const contentType = (res.headers?.get?.('content-type') || '').trim().toLowerCase();
    const headerDiag = (
      res.headers?.get?.('x-imagex-diagnostic') ||
      res.headers?.get?.('x-playback-diagnostic') ||
      ''
    )
      .trim()
      .toLowerCase();

    // Single body read under the same 28s timeout budget.
    const rawBody = await res.text();

    if (callerSignal?.aborted) return null;
    if (timedOut) {
      return makeDiagnosticPayload({ stage: 'resolution', code: 'resolution_timeout' });
    }

    if (res.status === 410 || headerDiag === 'source_unavailable') {
      return makeDiagnosticPayload({
        stage: 'resolution',
        code: 'source_unavailable',
        httpStatus: res.status,
      });
    }

    if (!res.ok) {
      if (res.status === 429) {
        return makeDiagnosticPayload({
          stage: 'resolution',
          code: 'rate_limited',
          httpStatus: 429,
        });
      }
      if (res.status === 401) {
        return makeDiagnosticPayload({
          stage: 'resolution',
          code: 'session_expired',
          httpStatus: 401,
        });
      }
      if (
        res.status === 403 &&
        isTextOrEmptyContentType(contentType) &&
        hasCloudflareMarker(rawBody)
      ) {
        return makeDiagnosticPayload({
          stage: 'resolution',
          code: 'session_expired',
          httpStatus: 403,
        });
      }
      return makeDiagnosticPayload({
        stage: 'resolution',
        code: 'request_failed',
        httpStatus: res.status,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch (err) {
      if (err instanceof SyntaxError) {
        if (isTextOrEmptyContentType(contentType) && hasCloudflareMarker(rawBody)) {
          return makeDiagnosticPayload({
            stage: 'resolution',
            code: 'session_expired',
          });
        }
        return makeDiagnosticPayload({
          stage: 'resolution',
          code: 'request_failed',
        });
      }
      throw err;
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return makeDiagnosticPayload({
        stage: 'resolution',
        code: 'request_failed',
      });
    }

    return parsed as VideoStreamQualitiesPayload<Q>;
  };

  try {
    const workPromise = runRequest();
    workPromise.catch(() => {});

    const outcome = await Promise.race([workPromise, timeoutPromise]);
    if (outcome === TIMEOUT_SENTINEL) {
      if (callerSignal?.aborted) return null;
      return makeDiagnosticPayload({
        stage: 'resolution',
        code: 'resolution_timeout',
      });
    }
    return outcome;
  } catch {
    if (callerSignal?.aborted) return null;
    if (timedOut) {
      return makeDiagnosticPayload({
        stage: 'resolution',
        code: 'resolution_timeout',
      });
    }
    return makeDiagnosticPayload({
      stage: 'resolution',
      code: 'network_error',
    });
  } finally {
    if (timeoutId !== undefined && typeof globalThis.clearTimeout === 'function') {
      globalThis.clearTimeout(timeoutId);
    }
    if (callerSignal) {
      callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }
}
