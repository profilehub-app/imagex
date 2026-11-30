import React, { useEffect, useState } from 'react';
import { MonitorDown, Power, ShieldCheck, X } from 'lucide-react';
import { ModalPortal } from './ModalPortal';
import { useAppStore } from '../../store/useAppStore';
import { translations } from '../../i18n/translations';
import { getModalAnimationClass, getSpeedClass } from '../../services/motionConfig';
import { desktopBackgroundApi } from '../../services/desktopBackgroundApi';

export const CloseBehaviorModal: React.FC = () => {
  const [open, setOpen] = useState(false);
  const [rememberChoice, setRememberChoice] = useState(false);
  const [submitting, setSubmitting] = useState<'hide_to_tray' | 'quit' | null>(null);

  const language = useAppStore((s) => s.settings.language || 'pt-BR');
  const disableAllAnimations = useAppStore((s) => s.settings.disableAllAnimations);
  const modalAnimation = useAppStore((s) => s.settings.modalAnimation);
  const animationSpeed = useAppStore((s) => s.settings.animationSpeed);

  const t = (translations[language] || translations['pt-BR']).notifications;
  const noAnim = Boolean(disableAllAnimations);
  const modalAnimClass = getModalAnimationClass(modalAnimation, noAnim);
  const speedClass = noAnim ? '' : getSpeedClass(animationSpeed);

  useEffect(() => {
    const handleCloseRequested = () => {
      setRememberChoice(false);
      setSubmitting(null);
      setOpen(true);
    };
    window.addEventListener('imagex:desktop-close-requested', handleCloseRequested);
    return () => {
      window.removeEventListener('imagex:desktop-close-requested', handleCloseRequested);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting]);

  if (!open) return null;

  const handleConfirm = async (action: 'hide_to_tray' | 'quit') => {
    if (submitting) return;
    setSubmitting(action);
    try {
      if (rememberChoice) {
        await desktopBackgroundApi.updateConfig({
          closeBehavior: action === 'hide_to_tray' ? 'minimize_to_tray' : 'quit',
        });
      }
      await desktopBackgroundApi.performAction(action);
      setOpen(false);
    } catch {
      setOpen(false);
    } finally {
      setSubmitting(null);
    }
  };

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-[1300] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
        onClick={() => {
          if (!submitting) setOpen(false);
        }}
        role="dialog"
        aria-modal="true"
        aria-labelledby="close-behavior-modal-title"
      >
        <div
          className={`w-full max-w-md rounded-3xl glass-panel-elevated border border-border text-[var(--text-primary)] shadow-2xl p-6 space-y-5 relative ${modalAnimClass} ${speedClass}`.trim()}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            onClick={() => !submitting && setOpen(false)}
            disabled={Boolean(submitting)}
            aria-label={t.closeModalCancelBtn}
            className="absolute top-4 right-4 w-8 h-8 rounded-xl bg-surface hover:bg-surface-hover border border-border flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
          >
            <X className="w-4 h-4" />
          </button>

          <div className="flex items-start gap-3.5 pr-8">
            <div className="w-11 h-11 rounded-2xl bg-brand-500/15 border border-brand-500/30 flex items-center justify-center text-brand-400 shrink-0">
              <MonitorDown className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 id="close-behavior-modal-title" className="text-base font-bold text-[var(--text-primary)] leading-snug">
                {t.closeModalTitle}
              </h3>
              <p className="text-xs text-[var(--text-secondary)] mt-1 leading-relaxed">
                {t.closeModalSubtitle}
              </p>
            </div>
          </div>

          <div className="p-3.5 rounded-2xl bg-surface border border-border space-y-2">
            <div className="text-xs font-semibold text-[var(--text-primary)]">
              {t.closeModalWhyTitle}
            </div>
            <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
              {t.closeModalWhyBody}
            </p>
            <div className="pt-1.5 border-t border-border/60 flex items-center gap-2 text-[11px] font-medium text-brand-400">
              <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
              <span>{t.closeModalPrivacyBadge}</span>
            </div>
          </div>

          <label className="flex items-start gap-2.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={rememberChoice}
              onChange={(e) => setRememberChoice(e.target.checked)}
              disabled={Boolean(submitting)}
              className="mt-0.5 rounded border-border accent-brand-500"
            />
            <span className="text-xs text-[var(--text-secondary)] leading-relaxed">
              {t.closeModalRememberLabel}
            </span>
          </label>

          <div className="flex flex-col gap-2 pt-1">
            <button
              type="button"
              onClick={() => handleConfirm('hide_to_tray')}
              disabled={Boolean(submitting)}
              className="w-full px-4 py-2.5 rounded-xl bg-brand-600 hover:bg-brand-500 text-white text-sm font-semibold transition-colors flex items-center justify-center gap-2 disabled:opacity-60"
            >
              <MonitorDown className="w-4 h-4" />
              <span>{t.closeModalKeepRunningBtn}</span>
            </button>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => handleConfirm('quit')}
                disabled={Boolean(submitting)}
                className="px-3.5 py-2 rounded-xl bg-surface hover:bg-surface-hover border border-border text-xs font-semibold text-[var(--text-primary)] transition-colors flex items-center justify-center gap-1.5 disabled:opacity-60"
              >
                <Power className="w-3.5 h-3.5" />
                <span>{t.closeModalQuitBtn}</span>
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                disabled={Boolean(submitting)}
                className="px-3.5 py-2 rounded-xl bg-surface hover:bg-surface-hover border border-border text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors disabled:opacity-60"
              >
                {t.closeModalCancelBtn}
              </button>
            </div>
          </div>
        </div>
      </div>
    </ModalPortal>
  );
};
