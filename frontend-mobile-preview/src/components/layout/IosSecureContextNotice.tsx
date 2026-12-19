import React, { useState } from 'react';
import { ShieldAlert, X } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { translations } from '../../i18n/translations';
import { isIosInsecureHttp } from '../../services/apiBase';

/**
 * Dismissible notice shown ONLY on iOS/iPadOS Safari when opened over non-secure HTTP
 * (e.g., LAN IP http://192.168.x.x:8100), where WebKit disables Service Worker and OPFS.
 * Never renders on Android APK, Desktop, localhost, or HTTPS origins.
 */
export const IosSecureContextNotice: React.FC = () => {
  const show = isIosInsecureHttp();
  const language = useAppStore((s) => s.settings?.language || 'pt-BR');
  const [dismissed, setDismissed] = useState(false);

  if (!show || dismissed) return null;

  const t = translations[language]?.iosPwa || translations['pt-BR'].iosPwa;

  return (
    <div
      role="status"
      data-testid="ios-insecure-context-notice"
      className="mx-3 mt-2 mb-1 sm:mx-4 rounded-2xl border border-amber-500/35 bg-amber-500/[0.10] backdrop-blur-md px-3.5 py-3 flex items-start sm:items-center justify-between gap-2.5 shrink-0"
    >
      <div className="flex items-start sm:items-center gap-2.5 min-w-0 flex-1">
        <span className="mt-0.5 sm:mt-0 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-amber-500/40 bg-amber-500/15 text-amber-300">
          <ShieldAlert size={15} aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-bold leading-snug text-[var(--text-primary)]">
            {t.insecureTitle}
          </p>
          <p className="text-[11px] leading-snug text-[var(--text-secondary)] mt-0.5">
            {t.insecureDesc}
          </p>
        </div>
      </div>
      <button
        type="button"
        onClick={() => setDismissed(true)}
        aria-label={t.dismiss}
        data-testid="ios-insecure-notice-dismiss-btn"
        className="inline-flex h-10 w-10 min-h-[40px] min-w-[40px] sm:h-9 sm:w-9 sm:min-h-[36px] sm:min-w-[36px] shrink-0 items-center justify-center rounded-xl border border-transparent text-[var(--text-secondary)] hover:bg-white/10 hover:text-[var(--text-primary)] transition-colors cursor-pointer"
      >
        <X size={15} aria-hidden="true" />
      </button>
    </div>
  );
};
