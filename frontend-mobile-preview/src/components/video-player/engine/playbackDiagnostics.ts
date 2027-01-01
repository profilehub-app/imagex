import { translations } from '../../../i18n/translations';
import type { Language } from '../../../types';

export type PlaybackDiagnosticCode =
  | 'resolution_timeout' | 'extraction_failed' | 'no_formats' | 'request_failed'
  | 'source_unavailable' | 'rate_limited' | 'session_expired'
  | 'network_error' | 'startup_timeout' | 'decode_error' | 'unsupported'
  | 'offline_blob_read_error' | 'offline_decode_error' | 'offline_format_unsupported'
  | 'hls_error' | 'unknown';
export type PlaybackDiagnostic = {
  stage: 'resolution' | 'transport' | 'playback';
  code: PlaybackDiagnosticCode;
  httpStatus?: number;
  detail?: string;
};

const codes = new Set<PlaybackDiagnosticCode>([
  'resolution_timeout', 'extraction_failed', 'no_formats', 'request_failed',
  'source_unavailable', 'rate_limited', 'session_expired',
  'network_error', 'startup_timeout', 'decode_error', 'unsupported',
  'offline_blob_read_error', 'offline_decode_error', 'offline_format_unsupported',
  'hls_error', 'unknown',
]);

/** Accept only the small, non-sensitive wire contract; never expose raw errors or URLs. */
export function parsePlaybackDiagnostic(value: unknown): PlaybackDiagnostic | null {
  if (!value || typeof value !== 'object') return null;
  const input = value as Record<string, unknown>;
  if (input.stage !== 'resolution' && input.stage !== 'transport' && input.stage !== 'playback') return null;
  if (typeof input.code !== 'string' || !codes.has(input.code as PlaybackDiagnosticCode)) return null;
  const result: PlaybackDiagnostic = { stage: input.stage, code: input.code as PlaybackDiagnosticCode };
  const status = input.http_status ?? input.httpStatus;
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) result.httpStatus = status;
  if (typeof input.detail === 'string' && input.detail.trim()) result.detail = input.detail.trim();
  return result;
}

export function fromMediaError(
  value: unknown,
  options?: { isOfflineLocal?: boolean },
): PlaybackDiagnostic | null {
  if (!value || typeof value !== 'object') return null;
  const code = (value as { code?: unknown }).code;
  if (code === 1) return null; // MEDIA_ERR_ABORTED is commonly intentional during teardown.
  if (options?.isOfflineLocal) {
    if (code === 2) return { stage: 'playback', code: 'offline_blob_read_error' };
    if (code === 3) return { stage: 'playback', code: 'offline_decode_error' };
    if (code === 4) return { stage: 'playback', code: 'offline_format_unsupported' };
    return null;
  }
  if (code === 2) return { stage: 'transport', code: 'network_error' };
  if (code === 3) return { stage: 'playback', code: 'decode_error' };
  if (code === 4) return { stage: 'playback', code: 'unsupported' };
  return null; // Aborts are commonly intentional during teardown.
}

export function fromHlsError(value: unknown): PlaybackDiagnostic | null {
  if (!value || typeof value !== 'object') return null;
  const data = value as {
    type?: unknown;
    details?: unknown;
    response?: { code?: unknown; headers?: Record<string, unknown> | Headers };
  };
  const status = typeof data.response?.code === 'number' ? data.response.code : undefined;
  let headerDiag = '';
  const headers = data.response?.headers;
  if (headers) {
    if (typeof (headers as Headers).get === 'function') {
      headerDiag = String((headers as Headers).get('x-imagex-diagnostic') || '').trim().toLowerCase();
    } else if (typeof headers === 'object') {
      for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
        if (k.toLowerCase() === 'x-imagex-diagnostic') {
          headerDiag = String(v || '').trim().toLowerCase();
          break;
        }
      }
    }
  }
  if (headerDiag === 'source_unavailable') {
    return { stage: 'transport', code: 'source_unavailable', httpStatus: status ?? 410 };
  }
  if (data.type === 'networkError') return { stage: 'transport', code: 'network_error', ...(status ? { httpStatus: status } : {}) };
  if (data.details === 'manifestIncompatibleCodecsError' || data.details === 'bufferIncompatibleCodecsError') {
    return { stage: 'playback', code: 'unsupported' };
  }
  return { stage: 'playback', code: 'hls_error' };
}

const HTTP_STATUS_DIAGNOSTIC_CODES = new Set<PlaybackDiagnosticCode>([
  'request_failed',
  'network_error',
  'rate_limited',
  'source_unavailable',
  'session_expired',
]);

export function playbackDiagnosticMessage(diagnostic: PlaybackDiagnostic | null, language: Language): string {
  const messages = translations[language].player.playbackDiagnostics;
  const code = diagnostic?.code || 'unknown';
  if (code === 'unknown') return messages[diagnostic?.stage || 'playback'];
  const message = messages[code];
  const hasValidHttpStatus =
    typeof diagnostic?.httpStatus === 'number' &&
    Number.isInteger(diagnostic.httpStatus) &&
    diagnostic.httpStatus >= 400 &&
    diagnostic.httpStatus <= 599;
  return hasValidHttpStatus && HTTP_STATUS_DIAGNOSTIC_CODES.has(code)
    ? `${message} ${messages.http_status.replace('{status}', String(diagnostic.httpStatus))}`
    : message;
}
