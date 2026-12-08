export interface SentryBreadcrumb {
  category?: string;
  message?: string;
  timestamp?: number;
  level?: string;
  data?: Record<string, unknown>;
}

export interface SentryPrivacyEvent {
  event_id?: string;
  timestamp?: number;
  type?: string;
  level?: string;
  release?: string;
  user?: { ip_address?: string | null };
  tags?: Record<string, unknown>;
  fingerprint?: string[];
  breadcrumbs?: SentryBreadcrumb[] | { values?: SentryBreadcrumb[] };
  contexts?: {
    feedback?: Record<string, unknown>;
    diagnostics?: Record<string, unknown>;
    [key: string]: unknown;
  };
  exception?: {
    values?: Array<{
      type?: string;
      value?: string;
      stacktrace?: {
        frames?: Array<{ lineno?: number; colno?: number; filename?: string; function?: string }>;
      };
    }>;
  };
}

const SAFE_ERROR_TYPES = new Set([
  'Error',
  'TypeError',
  'ReferenceError',
  'RangeError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'DOMException',
  'AbortError',
  'QuotaExceededError',
  'NotAllowedError',
  'NotSupportedError',
  'NetworkError',
  'SecurityError',
  'InvalidStateError',
  'ChunkLoadError',
  'MediaError',
  'HttpError',
]);

const SAFE_TOKEN_RE = /^[a-z][a-z0-9_.-]{0,47}$/;
const SAFE_TAG_KEYS = new Set([
  'module',
  'operation',
  'error_category',
  'error_code',
  'screen',
  'platform',
  'viewport',
  'http_status',
]);
const SAFE_BREADCRUMB_CATEGORIES = new Set(['nav', 'op', 'net', 'media', 'state', 'ui']);
const SAFE_BUNDLE_ASSET_RE = /(?:^|\/)(assets\/[A-Za-z0-9_.-]+\.(?:js|mjs|cjs))(?:[?#].*)?$/;

function safeToken(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  return SAFE_TOKEN_RE.test(trimmed) ? trimmed : undefined;
}

function safeHttpStatus(raw: unknown): number | undefined {
  const num = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d{3}$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isInteger(num) && num >= 100 && num <= 599 ? num : undefined;
}

/**
 * Map a raw JS/DOM error message to a fixed, content-free technical category.
 * Raw error text is NEVER forwarded to Sentry.
 */
export function classifyErrorCategory(type?: string, rawMessage?: string): string {
  const t = (type || '').trim();
  const msg = (rawMessage || '').toLowerCase();
  if (t === 'QuotaExceededError' || msg.includes('quotaexceeded') || msg.includes('quota')) return 'idb_quota';
  if (t === 'AbortError' || msg.includes('aborted') || msg.includes('abort')) return 'abort';
  if (t === 'NotAllowedError' || msg.includes('notallowed') || msg.includes('user gesture') || msg.includes('permission')) return 'permission_denied';
  if (t === 'NotSupportedError' || msg.includes('not supported') || msg.includes('no supported source')) return 'media_unsupported';
  if (t === 'ChunkLoadError' || msg.includes('loading chunk') || msg.includes('failed to fetch dynamically imported module')) return 'chunk_load';
  if (msg.includes('indexeddb') || msg.includes('idbdatabase') || msg.includes('idbtransaction') || msg.includes('object store')) return 'idb_transaction';
  if (msg.includes('cannot read properties of null') || msg.includes('cannot read properties of undefined') || msg.includes('is not an object') || msg.includes('null is not an object') || msg.includes('undefined is not an object')) return 'null_deref';
  if (msg.includes('is not a function') || msg.includes('is not iterable')) return 'type_mismatch';
  if (msg.includes('timeout') || msg.includes('timed out')) return 'network_timeout';
  if (msg.includes('failed to fetch') || msg.includes('load failed') || msg.includes('networkerror') || msg.includes('network error')) return 'network_error';
  if (msg.includes('unexpected token') || msg.includes('json')) return 'json_parse';
  if (msg.includes('mediaerror') || msg.includes('decode') || msg.includes('hls')) return 'media_error';
  if (msg.includes('maximum call stack')) return 'stack_overflow';
  if (t === 'RangeError') return 'range_error';
  if (t === 'SyntaxError') return 'syntax_error';
  if (t === 'ReferenceError') return 'reference_error';
  if (t === 'URIError') return 'uri_error';
  if (t === 'SecurityError') return 'security_error';
  if (t === 'InvalidStateError') return 'invalid_state';
  return 'unexpected_error';
}

/**
 * Preserve only first-party Vite bundle asset paths (e.g. app:///assets/index-ABC123.js)
 * so sourcemaps can resolve exact code locations without ever leaking hostnames, IPs,
 * query params, or local filesystem paths.
 */
export function sanitizeFrameFilename(raw?: string): string {
  if (typeof raw !== 'string' || !raw.trim()) return 'application';
  // Reject Windows drive letters or local OS paths explicitly
  if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('file://')) return 'application';
  const match = raw.match(SAFE_BUNDLE_ASSET_RE);
  if (match && match[1]) {
    return `app:///${match[1]}`;
  }
  return 'application';
}

function sanitizeTags(rawTags?: Record<string, unknown>): Record<string, string> | undefined {
  if (!rawTags || typeof rawTags !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawTags)) {
    if (!SAFE_TAG_KEYS.has(k)) continue;
    if (k === 'http_status') {
      const code = safeHttpStatus(v);
      if (code !== undefined) out[k] = String(code);
      continue;
    }
    const tok = safeToken(v);
    if (tok) out[k] = tok;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeDiagnosticsContext(raw?: Record<string, unknown>): Record<string, string | number | boolean> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, string | number | boolean> = {};
  const tokenKeys = ['module', 'operation', 'error_category', 'error_code', 'screen', 'platform', 'viewport'];
  for (const k of tokenKeys) {
    const tok = safeToken(raw[k]);
    if (tok) out[k] = tok;
  }
  const boolKeys = ['online', 'pwa_standalone', 'safe_mode'];
  for (const k of boolKeys) {
    if (typeof raw[k] === 'boolean') out[k] = raw[k] as boolean;
  }
  const status = safeHttpStatus(raw.http_status);
  if (status !== undefined) out.http_status = status;
  if (typeof raw.media_error_code === 'number' && Number.isInteger(raw.media_error_code) && raw.media_error_code >= 0 && raw.media_error_code <= 9) {
    out.media_error_code = raw.media_error_code;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeBreadcrumbs(raw?: SentryBreadcrumb[] | { values?: SentryBreadcrumb[] }): SentryBreadcrumb[] | undefined {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.values) ? raw.values : [];
  if (!list.length) return undefined;
  const out: SentryBreadcrumb[] = [];
  for (const b of list.slice(-15)) {
    if (!b || typeof b !== 'object') continue;
    const category = typeof b.category === 'string' && SAFE_BREADCRUMB_CATEGORIES.has(b.category) ? b.category : undefined;
    const message = safeToken(b.message);
    if (!category || !message) continue;
    const cleanData: Record<string, string | number | boolean> = {};
    if (b.data && typeof b.data === 'object') {
      for (const [dk, dv] of Object.entries(b.data)) {
        const cleanKey = safeToken(dk);
        if (!cleanKey) continue;
        if (typeof dv === 'boolean') {
          cleanData[cleanKey] = dv;
        } else if (typeof dv === 'number' && Number.isFinite(dv)) {
          cleanData[cleanKey] = dv;
        } else {
          const dt = safeToken(dv);
          if (dt) cleanData[cleanKey] = dt;
        }
      }
    }
    out.push({
      category,
      message,
      level: 'info',
      ...(typeof b.timestamp === 'number' && Number.isFinite(b.timestamp) ? { timestamp: b.timestamp } : {}),
      ...(Object.keys(cleanData).length > 0 ? { data: cleanData } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

/** Keep only deliberately provided feedback or a content-free, technically actionable automatic error. */
export function sanitizeSentryEvent(event: SentryPrivacyEvent, monitoringEnabled: boolean): SentryPrivacyEvent | null {
  if (event.type === 'feedback') {
    const feedback = event.contexts?.feedback as Record<string, unknown> | undefined;
    if (!feedback || typeof feedback.message !== 'string') return null;
    return {
      event_id: event.event_id,
      timestamp: event.timestamp,
      type: 'feedback',
      level: 'info',
      user: { ip_address: null },
      contexts: {
        feedback: {
          message: feedback.message,
          ...(typeof feedback.contact_email === 'string' ? { contact_email: feedback.contact_email } : {}),
          source: 'user',
        },
      },
    };
  }
  if (!monitoringEnabled || event.type) return null;
  const values = event.exception?.values;
  if (!values?.length) return null;

  const cleanTags = sanitizeTags(event.tags) || {};
  const cleanDiag = sanitizeDiagnosticsContext(event.contexts?.diagnostics as Record<string, unknown> | undefined) || {};
  const operation = cleanTags.operation || (typeof cleanDiag.operation === 'string' ? cleanDiag.operation : undefined);
  const firstVal = values[0];
  const firstType = firstVal.type && SAFE_ERROR_TYPES.has(firstVal.type) ? firstVal.type : 'Error';
  const category = cleanTags.error_category
    || (typeof cleanDiag.error_category === 'string' ? cleanDiag.error_category : undefined)
    || classifyErrorCategory(firstVal.type, firstVal.value);

  cleanTags.error_category = category;
  cleanDiag.error_category = category;
  if (operation && !cleanTags.module && operation.includes('.')) {
    const mod = safeToken(operation.split('.')[0]);
    if (mod) {
      cleanTags.module = mod;
      cleanDiag.module = mod;
    }
  }

  const cleanBreadcrumbs = sanitizeBreadcrumbs(event.breadcrumbs);
  const cleanFingerprint = operation
    ? [operation, firstType, category]
    : category !== 'unexpected_error'
      ? [firstType, category]
      : undefined;

  return {
    event_id: event.event_id,
    timestamp: event.timestamp,
    level: 'error',
    user: { ip_address: null },
    ...(event.release && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(event.release) ? { release: event.release } : {}),
    ...(Object.keys(cleanTags).length > 0 ? { tags: cleanTags } : {}),
    ...(cleanFingerprint ? { fingerprint: cleanFingerprint } : {}),
    ...(Object.keys(cleanDiag).length > 0 ? { contexts: { diagnostics: cleanDiag } } : {}),
    ...(cleanBreadcrumbs ? { breadcrumbs: cleanBreadcrumbs } : {}),
    exception: {
      values: values.map(value => {
        const safeType = value.type && SAFE_ERROR_TYPES.has(value.type) ? value.type : 'Error';
        const valCategory = classifyErrorCategory(value.type, value.value);
        const safeValue = operation
          ? `${operation}: ${valCategory}`
          : valCategory !== 'unexpected_error'
            ? valCategory
            : 'Unexpected error';
        return {
          type: safeType,
          // Raw error messages and local file paths are never sent; only fixed technical codes and bundle assets.
          value: safeValue,
          stacktrace: value.stacktrace
            ? {
                frames: (value.stacktrace.frames || []).map(frame => ({
                  lineno: frame.lineno,
                  colno: frame.colno,
                  filename: sanitizeFrameFilename(frame.filename),
                })),
              }
            : undefined,
        };
      }),
    },
  };
}
