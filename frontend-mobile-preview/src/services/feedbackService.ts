import { version as appVersion } from '../../package.json';
import {
  classifyErrorCategory,
  sanitizeSentryEvent,
  type SentryBreadcrumb,
  type SentryPrivacyEvent,
} from './sentryPrivacy';

type FeedbackForm = { appendToDom(): void; removeFromDom(): void; open(): void };
type SentryScope = {
  setTags?(tags: Record<string, string>): void;
  setContext?(name: string, context: Record<string, unknown>): void;
};
type SentrySdk = {
  addEventProcessor(processor: (event: SentryPrivacyEvent) => SentryPrivacyEvent | null): void;
  init(options: Record<string, unknown>): void;
  globalHandlersIntegration(): unknown;
  feedbackIntegration(options: Record<string, unknown>): unknown;
  getFeedback(): { createForm(options: Record<string, unknown>): Promise<FeedbackForm> } | undefined;
  captureException?(error: unknown, hint?: Record<string, unknown>): string;
  withScope?(callback: (scope: SentryScope) => void): void;
};

export interface DiagnosticErrorMeta {
  errorCode?: string;
  httpStatus?: number;
  mediaErrorCode?: number;
  screen?: string;
  safeMode?: boolean;
}

const configuredDsn = __IMAGEX_SENTRY_SDK_AVAILABLE__ ? (import.meta.env.VITE_SENTRY_DSN?.trim() || '') : '';
let monitoringEnabled = () => false;
let sdkPromise: Promise<SentrySdk> | undefined;
let noticeShownThisSession = false;
const DIAGNOSTICS_NOTICE_KEY = 'imagex_error_reporting_notice_shown';

// Allowlisted in-memory ring buffer of technical actions (never stores URLs, titles, or user content).
const MAX_DIAGNOSTIC_BREADCRUMBS = 15;
const diagnosticBreadcrumbs: SentryBreadcrumb[] = [];
let currentDiagnosticScreen = 'unknown';

function detectPlatformBucket(): string {
  if (typeof navigator === 'undefined') return 'unknown';
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && typeof document !== 'undefined' && 'ontouchend' in document)) {
    return 'ios_webkit';
  }
  if (/Android/i.test(ua)) return 'android';
  if (/Windows/i.test(ua)) return 'windows';
  if (/Macintosh|Mac OS X/i.test(ua)) return /Safari/i.test(ua) && !/Chrome|Chromium/i.test(ua) ? 'macos_safari' : 'macos';
  if (/Linux/i.test(ua)) return 'linux';
  return 'other';
}

function detectViewportBucket(): string {
  if (typeof window === 'undefined') return 'unknown';
  const w = window.innerWidth || 0;
  if (w <= 380) return 'mobile_compact';
  if (w <= 640) return 'mobile';
  if (w <= 1024) return 'tablet';
  if (w <= 1600) return 'desktop';
  return 'widescreen';
}

function isPwaStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return Boolean(nav.standalone || window.matchMedia?.('(display-mode: standalone)')?.matches);
}

function buildRuntimeDiagnostics(extra?: DiagnosticErrorMeta & { operation?: string; errorCategory?: string }): Record<string, unknown> {
  const screen = extra?.screen || currentDiagnosticScreen || 'unknown';
  return {
    screen,
    platform: detectPlatformBucket(),
    viewport: detectViewportBucket(),
    pwa_standalone: isPwaStandalone(),
    online: typeof navigator !== 'undefined' ? Boolean(navigator.onLine) : true,
    ...(typeof extra?.safeMode === 'boolean' ? { safe_mode: extra.safeMode } : {}),
    ...(extra?.operation ? { operation: extra.operation } : {}),
    ...(extra?.errorCategory ? { error_category: extra.errorCategory } : {}),
    ...(extra?.errorCode ? { error_code: extra.errorCode } : {}),
    ...(typeof extra?.httpStatus === 'number' ? { http_status: extra.httpStatus } : {}),
    ...(typeof extra?.mediaErrorCode === 'number' ? { media_error_code: extra.mediaErrorCode } : {}),
  };
}

export function setDiagnosticScreen(screen: string): void {
  const clean = (screen || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '_');
  if (!clean) return;
  if (currentDiagnosticScreen !== clean) {
    currentDiagnosticScreen = clean;
    recordDiagnosticAction(`screen.${clean}`, 'nav');
  }
}

export function recordDiagnosticAction(
  operation: string,
  category: 'nav' | 'op' | 'net' | 'media' | 'state' | 'ui' = 'op',
  data?: Record<string, string | number | boolean>,
): void {
  const cleanOp = (operation || '').trim().toLowerCase();
  if (!cleanOp) return;
  diagnosticBreadcrumbs.push({
    category,
    message: cleanOp,
    timestamp: Math.floor(Date.now() / 1000),
    level: 'info',
    ...(data ? { data } : {}),
  });
  if (diagnosticBreadcrumbs.length > MAX_DIAGNOSTIC_BREADCRUMBS) {
    diagnosticBreadcrumbs.splice(0, diagnosticBreadcrumbs.length - MAX_DIAGNOSTIC_BREADCRUMBS);
  }
}

export function captureDiagnosticError(
  operation: string,
  error: unknown,
  meta?: DiagnosticErrorMeta,
): void {
  const cleanOp = (operation || '').trim().toLowerCase();
  if (!cleanOp) return;
  const errObj = error instanceof Error ? error : new Error(typeof error === 'string' ? error : 'Unknown error');
  const errorCategory = classifyErrorCategory(errObj.name, errObj.message);

  recordDiagnosticAction(cleanOp, 'op', {
    error_category: errorCategory,
    ...(typeof meta?.httpStatus === 'number' ? { http_status: meta.httpStatus } : {}),
    ...(meta?.errorCode ? { error_code: meta.errorCode } : {}),
  });

  if (!configuredDsn || !monitoringEnabled() || !sdkPromise) return;

  const moduleName = cleanOp.includes('.') ? cleanOp.split('.')[0] : 'app';
  const runtimeDiag = buildRuntimeDiagnostics({ ...meta, operation: cleanOp, errorCategory });

  void sdkPromise.then(sentry => {
    if (!sentry.captureException) return;
    if (sentry.withScope) {
      sentry.withScope(scope => {
        scope.setTags?.({
          module: moduleName,
          operation: cleanOp,
          error_category: errorCategory,
          screen: String(runtimeDiag.screen || 'unknown'),
          platform: String(runtimeDiag.platform || 'unknown'),
          viewport: String(runtimeDiag.viewport || 'unknown'),
          ...(meta?.errorCode ? { error_code: meta.errorCode } : {}),
          ...(typeof meta?.httpStatus === 'number' ? { http_status: String(meta.httpStatus) } : {}),
        });
        scope.setContext?.('diagnostics', runtimeDiag);
        sentry.captureException?.(errObj);
      });
    } else {
      sentry.captureException(errObj);
    }
  }).catch(() => {});
}

export function feedbackConfigured(): boolean {
  return Boolean(configuredDsn);
}

export function claimDiagnosticsNotice(): boolean {
  if (noticeShownThisSession) return false;
  noticeShownThisSession = true;
  try {
    if (localStorage.getItem(DIAGNOSTICS_NOTICE_KEY) === '1') return false;
    localStorage.setItem(DIAGNOSTICS_NOTICE_KEY, '1');
  } catch (_) {
    // If storage is unavailable, show the disclosure again on the next launch.
  }
  return true;
}

function enrichAndSanitize(event: SentryPrivacyEvent): SentryPrivacyEvent | null {
  if (event.type === 'feedback') {
    return sanitizeSentryEvent(event, monitoringEnabled());
  }
  const runtimeDiag = buildRuntimeDiagnostics();
  const merged: SentryPrivacyEvent = {
    ...event,
    tags: {
      screen: runtimeDiag.screen,
      platform: runtimeDiag.platform,
      viewport: runtimeDiag.viewport,
      ...(event.tags || {}),
    },
    contexts: {
      ...(event.contexts || {}),
      diagnostics: {
        ...runtimeDiag,
        ...((event.contexts?.diagnostics as Record<string, unknown> | undefined) || {}),
      },
    },
    breadcrumbs: diagnosticBreadcrumbs.slice(-MAX_DIAGNOSTIC_BREADCRUMBS),
  };
  return sanitizeSentryEvent(merged, monitoringEnabled());
}

export async function initializeFeedback(getMonitoringEnabled: () => boolean): Promise<boolean> {
  monitoringEnabled = getMonitoringEnabled;
  if (!configuredDsn) return false;
  if (!sdkPromise) {
    // The older updater may build before installing the optional SDK. Vite
    // substitutes a failure-only module in that situation.
    // @ts-ignore Optional at build time for legacy source installations.
    sdkPromise = (import('@sentry/browser') as Promise<SentrySdk>).then(sentry => {
      sentry.addEventProcessor(event => enrichAndSanitize(event));
      sentry.init({
        dsn: configuredDsn,
        release: appVersion,
        defaultIntegrations: false,
        integrations: [
          sentry.globalHandlersIntegration(),
          sentry.feedbackIntegration({ autoInject: false, showName: false, isEmailRequired: false }),
        ],
        sendClientReports: false,
        dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
        beforeSend: (event: SentryPrivacyEvent) => enrichAndSanitize(event),
      });
      return sentry;
    }).catch(error => {
      sdkPromise = undefined;
      throw error;
    });
  }
  await sdkPromise;
  return true;
}

export async function openFeedback(isEn: boolean, isLight: boolean): Promise<boolean> {
  if (!configuredDsn || !sdkPromise) return false;
  const sentry = await sdkPromise;
  const feedback = sentry.getFeedback();
  if (!feedback) return false;
  let form: FeedbackForm;
  form = await feedback.createForm({
    colorScheme: isLight ? 'light' : 'dark',
    showName: false,
    showEmail: true,
    isEmailRequired: false,
    enableScreenshot: true,
    formTitle: isEn ? 'Send feedback' : 'Enviar feedback',
    messageLabel: isEn ? 'What would you like to share?' : 'O que você gostaria de contar?',
    messagePlaceholder: isEn ? 'Describe a problem, suggestion or other feedback.' : 'Descreva um problema, sugestão ou outro comentário.',
    emailLabel: isEn ? 'Email (optional)' : 'E-mail (opcional)',
    emailPlaceholder: isEn ? 'For a reply, if you wish' : 'Para receber uma resposta, se quiser',
    submitButtonLabel: isEn ? 'Send feedback' : 'Enviar feedback',
    cancelButtonLabel: isEn ? 'Cancel' : 'Cancelar',
    confirmButtonLabel: isEn ? 'Confirm' : 'Confirmar',
    addScreenshotButtonLabel: isEn ? 'Add screenshot' : 'Adicionar captura de tela',
    removeScreenshotButtonLabel: isEn ? 'Remove screenshot' : 'Remover captura de tela',
    highlightToolText: isEn ? 'Highlight' : 'Destacar',
    hideToolText: isEn ? 'Hide' : 'Ocultar',
    removeHighlightText: isEn ? 'Remove' : 'Remover',
    isRequiredLabel: isEn ? 'Required' : 'Obrigatório',
    successMessageText: isEn ? 'Thank you for your feedback!' : 'Obrigado pelo seu feedback!',
    errorEmptyMessageText: isEn ? 'Please enter a message.' : 'Escreva uma mensagem.',
    errorNoClientText: isEn ? 'Feedback is not available right now.' : 'O feedback não está disponível agora.',
    errorTimeoutText: isEn ? 'Sending timed out. Please try again.' : 'O envio demorou demais. Tente novamente.',
    errorForbiddenText: isEn ? 'Sending is unavailable from this address.' : 'O envio não está disponível neste endereço.',
    errorGenericText: isEn ? 'Could not send feedback. Please try again.' : 'Não foi possível enviar. Tente novamente.',
    onFormClose: () => form?.removeFromDom(),
  });
  form.appendToDom();
  form.open();
  return true;
}
