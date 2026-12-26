import React, { useEffect, useId, useState } from 'react';
import { Check, Download, X } from 'lucide-react';
import type { Language, OfflineVideoQuality } from '../../types';
import { translations } from '../../i18n/translations';
import { AppDialog } from './AppDialog';
import { MusicToggleSwitch } from '../music/hub/parts/MusicToggleSwitch';
import '../music/music-hub.css';

export interface OfflineVideoQualityOption {
  id: OfflineVideoQuality;
  labelKey: string;
  descKey: string;
}

export const OFFLINE_VIDEO_QUALITY_OPTIONS: OfflineVideoQualityOption[] = [
  { id: 'best', labelKey: 'offlineQualityBestLabel', descKey: 'offlineQualityBestDesc' },
  { id: '2160', labelKey: 'offlineQuality2160Label', descKey: 'offlineQuality2160Desc' },
  { id: '1440', labelKey: 'offlineQuality1440Label', descKey: 'offlineQuality1440Desc' },
  { id: '1080', labelKey: 'offlineQuality1080Label', descKey: 'offlineQuality1080Desc' },
  { id: '720', labelKey: 'offlineQuality720Label', descKey: 'offlineQuality720Desc' },
  { id: '480', labelKey: 'offlineQuality480Label', descKey: 'offlineQuality480Desc' },
  { id: '360', labelKey: 'offlineQuality360Label', descKey: 'offlineQuality360Desc' },
];

const normalizeDialogQuality = (q?: OfflineVideoQuality): OfflineVideoQuality =>
  q === 'best' || q === '2160' || q === '1440' || q === '1080' || q === '720' || q === '480' || q === '360'
    ? q
    : '1080';

interface OfflineVideoQualityDialogProps {
  open: boolean;
  title?: string;
  itemCount?: number;
  defaultQuality: OfflineVideoQuality;
  language: Language;
  onCancel: () => void;
  onConfirm: (quality: OfflineVideoQuality, saveAsDefault: boolean) => void;
}

export const OfflineVideoQualityDialog: React.FC<OfflineVideoQualityDialogProps> = ({
  open,
  title,
  itemCount,
  defaultQuality,
  language,
  onCancel,
  onConfirm,
}) => {
  const titleId = useId();
  const descId = useId();
  const defaultSwitchId = useId();
  const [selected, setSelected] = useState<OfflineVideoQuality>(() => normalizeDialogQuality(defaultQuality));
  const [saveAsDefault, setSaveAsDefault] = useState(false);

  useEffect(() => {
    if (open) {
      setSelected(normalizeDialogQuality(defaultQuality));
      setSaveAsDefault(false);
    }
  }, [open, defaultQuality]);

  if (!open) return null;

  const t = (translations[language]?.settings || translations['pt-BR'].settings) as Record<string, string>;

  return (
    <AppDialog
      titleId={titleId}
      descriptionId={descId}
      onClose={onCancel}
      className="m-auto w-[min(92vw,420px)] rounded-2xl border border-[var(--border-color)] bg-[var(--bg-surface)] p-0 text-[var(--text-primary)] shadow-2xl backdrop:bg-black/65 backdrop:backdrop-blur-sm"
    >
      <div className="p-5 space-y-4 max-h-[85vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <h2 id={titleId} className="text-sm font-bold text-[var(--text-primary)] truncate">
              {t.offlineQualityDialogTitle}
            </h2>
            {title && (
              <p className="text-xs font-medium text-[var(--text-primary)] truncate opacity-90">
                {title}
                {typeof itemCount === 'number' && itemCount > 1
                  ? ` · ${(t.offlineQualityDialogBatchHint || '{count}').replace('{count}', String(itemCount))}`
                  : ''}
              </p>
            )}
            <p id={descId} className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
              {t.offlineQualityDialogSubtitle}
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label={t.offlineQualityCancel}
            className="h-8 w-8 shrink-0 inline-flex items-center justify-center rounded-lg border border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] transition-colors"
          >
            <X size={16} />
          </button>
        </div>

        <div className="grid gap-1.5" role="radiogroup" aria-labelledby={titleId}>
          {OFFLINE_VIDEO_QUALITY_OPTIONS.map((opt) => {
            const active = selected === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                data-testid={`offline-quality-option-${opt.id}`}
                onClick={() => setSelected(opt.id)}
                className={`w-full min-h-[52px] px-3.5 py-2.5 rounded-xl border text-left flex items-center justify-between gap-3 transition-colors ${
                  active
                    ? 'border-[var(--accent-color)] bg-[var(--accent-color)]/[0.12] text-[var(--text-primary)]'
                    : 'border-transparent bg-[var(--bg-surface-elevated)] hover:bg-[var(--bg-surface-hover)] text-[var(--text-primary)]'
                }`}
              >
                <div className="min-w-0">
                  <div className="text-xs font-semibold leading-tight text-[var(--text-primary)]">
                    {t[opt.labelKey]}
                  </div>
                  <div className="text-[11px] leading-tight text-[var(--text-secondary)] mt-0.5">
                    {t[opt.descKey]}
                  </div>
                </div>
                <span
                  className={`h-5 w-5 shrink-0 inline-flex items-center justify-center rounded-full border ${
                    active
                      ? 'border-[var(--accent-color)] bg-[var(--accent-color)] text-white'
                      : 'border-[var(--border-color)] bg-transparent'
                  }`}
                >
                  {active && <Check size={12} strokeWidth={3} />}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center justify-between gap-3 px-1 py-0.5">
          <label
            htmlFor={defaultSwitchId}
            className="text-xs text-[var(--text-secondary)] cursor-pointer select-none leading-snug"
          >
            {t.offlineQualitySaveDefault}
          </label>
          <MusicToggleSwitch
            id={defaultSwitchId}
            checked={saveAsDefault}
            onChange={setSaveAsDefault}
            ariaLabel={t.offlineQualitySaveDefault}
          />
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onCancel}
            data-testid="offline-quality-cancel"
            className="h-10 px-4 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface-elevated)] hover:bg-[var(--bg-surface-hover)] text-xs font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] inline-flex items-center justify-center leading-tight transition-colors"
          >
            {t.offlineQualityCancel}
          </button>
          <button
            type="button"
            onClick={() => onConfirm(selected, saveAsDefault)}
            data-testid="offline-quality-confirm"
            className="h-10 px-4 rounded-xl border border-transparent bg-[var(--accent-color)] hover:opacity-90 text-xs font-bold text-white inline-flex items-center justify-center gap-1.5 leading-tight transition-opacity"
          >
            <Download size={14} />
            <span>{t.offlineQualityConfirm}</span>
          </button>
        </div>
      </div>
    </AppDialog>
  );
};
