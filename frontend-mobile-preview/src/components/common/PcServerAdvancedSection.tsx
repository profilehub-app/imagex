import React, { useId, useState } from 'react';
import { ChevronDown, Server } from 'lucide-react';
import {
  shouldCollapsePcServerControls,
  useClientPlatform,
} from '../../services/clientPlatform';
import { triggerHaptic } from '../../services/haptics';
import { useAppStore } from '../../store/useAppStore';
import { translations } from '../../i18n/translations';

interface PcServerAdvancedSectionProps {
  children: React.ReactNode;
  title?: string;
  hint?: string;
  className?: string;
  /** Optional test id for Playwright / E2E verification. */
  testId?: string;
}

/**
 * Wraps host/PC-server controls inside a collapsed-by-default accordion when the UI
 * is rendered on mobile or a remote desktop browser (INV-029).
 *
 * On Desktop App and PC loopback browser, renders `children` transparently without
 * adding extra DOM wrappers so desktop layouts and CSS selectors stay 100% intact.
 */
export const PcServerAdvancedSection: React.FC<PcServerAdvancedSectionProps> = ({
  children,
  title,
  hint,
  className = '',
  testId = 'pc-server-advanced-section',
}) => {
  const platform = useClientPlatform();
  const language = useAppStore((s) => s.settings.language || 'pt-BR');
  const disableAllAnimations = useAppStore((s) => Boolean(s.settings.disableAllAnimations));
  const [open, setOpen] = useState(false);
  const triggerId = useId();
  const panelId = useId();

  if (!shouldCollapsePcServerControls(platform)) {
    return <>{children}</>;
  }

  const isEn = language === 'en-US';
  const notifT = (translations[language]?.notifications || translations['pt-BR']?.notifications) as Record<
    string,
    string | undefined
  >;
  const resolvedTitle =
    title ||
    notifT?.settingsPcServerTitle ||
    (isEn ? 'Advanced: PC Server' : 'Avançado: Servidor PC');
  const resolvedHint =
    hint ||
    notifT?.settingsPcServerHint ||
    (isEn
      ? 'These options affect the host computer, not this device.'
      : 'Estas opções afetam o computador servidor, não este dispositivo.');

  const toggle = () => {
    triggerHaptic('tick');
    setOpen((prev) => !prev);
  };

  return (
    <div
      data-testid={testId}
      className={`rounded-2xl border border-[var(--border-color)] bg-[var(--bg-surface)] ${
        open ? '' : 'overflow-hidden'
      } ${className}`.trim()}
    >
      <button
        id={triggerId}
        type="button"
        onClick={toggle}
        aria-expanded={open}
        aria-controls={panelId}
        className="w-full min-h-[48px] px-4 py-3 rounded-2xl flex items-center justify-between gap-3 text-left cursor-pointer hover:bg-[var(--bg-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-color)] transition-colors"
      >
        <span className="flex items-start gap-3 min-w-0">
          <span
            aria-hidden="true"
            className="mt-0.5 h-8 w-8 rounded-xl shrink-0 inline-flex items-center justify-center bg-[var(--bg-surface-elevated)] border border-[var(--border-color)] text-[var(--text-secondary)]"
          >
            <Server size={15} />
          </span>
          <span className="min-w-0 space-y-0.5">
            <span className="block text-xs font-bold text-[var(--text-primary)] leading-snug">
              {resolvedTitle}
            </span>
            <span className="block text-[11px] leading-snug text-[var(--text-secondary)]">
              {resolvedHint}
            </span>
          </span>
        </span>
        <ChevronDown
          size={16}
          aria-hidden="true"
          className={`shrink-0 text-[var(--text-muted)] motion-reduce:transition-none ${
            disableAllAnimations ? '' : 'transition-transform duration-200'
          } ${open ? 'rotate-180' : ''}`.trim()}
        />
      </button>

      {open && (
        <div
          id={panelId}
          role="region"
          aria-labelledby={triggerId}
          className="px-3.5 pb-4 pt-2 border-t border-[var(--border-color)] space-y-4"
        >
          {children}
        </div>
      )}
    </div>
  );
};
