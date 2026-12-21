import React from 'react';
import { CheckCircle2 } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { translations } from '../../i18n/translations';

interface OfflineSavedBadgeProps {
  variant?: 'compact' | 'pill';
  title?: string;
  className?: string;
}

/**
 * Subtle, high-contrast glass badge indicating that an album or video
 * is safely stored locally on the device and available completely offline.
 */
export const OfflineSavedBadge: React.FC<OfflineSavedBadgeProps> = ({
  variant = 'compact',
  title,
  className = '',
}) => {
  const language = useAppStore((s) => s.settings?.language || 'pt-BR');
  const t = (translations[language]?.androidServer || translations['pt-BR'].androidServer) as Record<string, string>;
  const label = t.offlineBadge || 'Offline';
  const resolvedTitle = title || t.offlineBadgeTitle || label;

  if (variant === 'pill') {
    return (
      <span
        data-testid="offline-saved-badge"
        title={resolvedTitle}
        aria-label={resolvedTitle}
        className={`inline-flex h-6 shrink-0 items-center justify-center gap-1 rounded-full border border-emerald-400/35 bg-emerald-500/15 px-2 text-[11px] font-bold leading-tight text-emerald-300 backdrop-blur-md shadow-sm ${className}`}
      >
        <CheckCircle2 size={12} strokeWidth={2.4} aria-hidden="true" />
        <span>{label}</span>
      </span>
    );
  }

  return (
    <span
      data-testid="offline-saved-badge"
      title={resolvedTitle}
      aria-label={resolvedTitle}
      className={`inline-flex h-6 shrink-0 items-center justify-center gap-1 rounded-full border border-emerald-400/35 bg-black/65 px-2 text-[11px] font-medium leading-tight text-emerald-300 backdrop-blur-md shadow-sm ${className}`}
    >
      <CheckCircle2 size={11} strokeWidth={2.3} aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
};
