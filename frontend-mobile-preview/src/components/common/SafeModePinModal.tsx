import React, { useEffect, useState } from 'react';
import { AlertTriangle, KeyRound, Lock, ShieldCheck, X } from 'lucide-react';
import { ModalPortal } from './ModalPortal';
import { useAppStore } from '../../store/useAppStore';
import { PinModalPurpose, useContentSafetyStore } from '../../store/useContentSafetyStore';
import { translations } from '../../i18n/translations';
import { getModalAnimationClass, getSpeedClass } from '../../services/motionConfig';
import { soundEffects } from '../../services/soundEffects';
import type { AnimationSpeed, Language, ModalAnimation } from '../../types';

export interface SafeModePinDialogContentProps {
  purpose: PinModalPurpose;
  lang: Language;
  disableAllAnimations: boolean;
  modalAnimation?: ModalAnimation;
  animationSpeed?: AnimationSpeed;
  currentPin: string;
  newPin: string;
  confirmPin: string;
  onCurrentPinChange: (v: string) => void;
  onNewPinChange: (v: string) => void;
  onConfirmPinChange: (v: string) => void;
  displayedError: string | null;
  errorKey?: number;
  submitting: boolean;
  cooldownSeconds: number;
  onCancel: () => void;
  onSubmit: (e: React.FormEvent) => void;
}

export const SafeModePinDialogContent: React.FC<SafeModePinDialogContentProps> = ({
  purpose,
  lang,
  disableAllAnimations,
  modalAnimation,
  animationSpeed,
  currentPin,
  newPin,
  confirmPin,
  onCurrentPinChange,
  onNewPinChange,
  onConfirmPinChange,
  displayedError,
  errorKey = 0,
  submitting,
  cooldownSeconds,
  onCancel,
  onSubmit,
}) => {
  const t = translations[lang]?.safeMode || translations['pt-BR'].safeMode;
  const noAnim = Boolean(disableAllAnimations);
  const modalAnimClass = getModalAnimationClass(modalAnimation, noAnim);
  const speedClass = noAnim ? '' : getSpeedClass(animationSpeed);

  const needsCurrentPin =
    purpose === 'unlock' || purpose === 'change' || purpose === 'remove' || purpose === 'confirm_config';
  const needsNewPin = purpose === 'setup' || purpose === 'change';

  const modalTitle =
    purpose === 'unlock'
      ? t.pinModalTitleUnlock
      : purpose === 'setup'
        ? t.pinModalTitleSetup
        : purpose === 'change'
          ? t.pinModalTitleChange
          : purpose === 'confirm_config'
            ? t.pinModalTitleConfirmConfig
            : t.pinModalTitleRemove;

  const modalDesc =
    purpose === 'unlock'
      ? t.pinModalDescUnlock
      : purpose === 'setup'
        ? t.pinModalDescSetup
        : purpose === 'change'
          ? t.pinModalDescChange
          : purpose === 'confirm_config'
            ? t.pinModalDescConfirmConfig
            : t.pinModalDescRemove;

  const submitLabel =
    purpose === 'unlock'
      ? t.pinSubmitUnlock
      : purpose === 'remove'
        ? t.pinSubmitRemove
        : t.pinSubmitSave;

  return (
    <div
      className={`w-full max-w-md rounded-3xl bg-surface-elevated/95 glass-panel-elevated border border-border text-[var(--text-primary)] shadow-2xl p-6 space-y-5 relative ${modalAnimClass} ${speedClass}`.trim()}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div className="w-11 h-11 rounded-2xl bg-brand-500/15 border border-brand-500/30 flex items-center justify-center text-brand-400 shrink-0">
            <span className={noAnim ? 'inline-flex' : 'inline-flex cute-tilt-hop'}>
              {purpose === 'unlock' ? (
                <Lock size={20} aria-hidden="true" />
              ) : (
                <KeyRound size={20} aria-hidden="true" />
              )}
            </span>
          </div>
          <div className="min-w-0">
            <h2
              id="safe-mode-pin-modal-title"
              className="text-base font-extrabold text-[var(--text-primary)] leading-tight"
            >
              {modalTitle}
            </h2>
            <p className="text-xs text-[var(--text-secondary)] mt-1 leading-relaxed">
              {modalDesc}
            </p>
          </div>
        </div>

        <button
          type="button"
          disabled={submitting}
          onClick={onCancel}
          aria-label={t.pinCancelBtn}
          className={`p-1.5 rounded-xl bg-surface border border-border text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer ${
            noAnim ? '' : `cute-icon-btn ${speedClass}`
          }`.trim()}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>

      <form onSubmit={onSubmit} className="space-y-4">
        {needsCurrentPin && (
          <div className="space-y-1.5">
            <label className="block text-xs font-bold text-[var(--text-primary)]">
              {t.pinCurrentLabel}
            </label>
            <input
              type="password"
              autoFocus
              autoComplete="current-password"
              value={currentPin}
              onChange={(e) => onCurrentPinChange(e.target.value)}
              placeholder={t.pinPlaceholder}
              disabled={submitting}
              className="w-full px-3.5 py-2.5 rounded-xl bg-surface border border-border text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-brand-500"
            />
          </div>
        )}

        {needsNewPin && (
          <>
            <div className="space-y-1.5">
              <label className="block text-xs font-bold text-[var(--text-primary)]">
                {t.pinNewLabel}
              </label>
              <input
                type="password"
                autoFocus={!needsCurrentPin}
                autoComplete="new-password"
                value={newPin}
                onChange={(e) => onNewPinChange(e.target.value)}
                placeholder={t.pinPlaceholder}
                disabled={submitting}
                className="w-full px-3.5 py-2.5 rounded-xl bg-surface border border-border text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-brand-500"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-bold text-[var(--text-primary)]">
                {t.pinConfirmLabel}
              </label>
              <input
                type="password"
                autoComplete="new-password"
                value={confirmPin}
                onChange={(e) => onConfirmPinChange(e.target.value)}
                placeholder={t.pinPlaceholder}
                disabled={submitting}
                className="w-full px-3.5 py-2.5 rounded-xl bg-surface border border-border text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-brand-500"
              />
            </div>
          </>
        )}

        {displayedError && (
          <div
            key={errorKey}
            role="alert"
            className="flex items-start gap-2.5 rounded-2xl bg-rose-500/15 border border-rose-500/40 px-3.5 py-2.5 text-xs font-semibold text-rose-400"
          >
            <span className={noAnim ? 'inline-flex mt-0.5 shrink-0' : 'inline-flex mt-0.5 shrink-0 cute-toast-wiggle'}>
              <AlertTriangle size={15} aria-hidden="true" />
            </span>
            <span>{displayedError}</span>
          </div>
        )}

        <p className="text-[11px] text-[var(--text-secondary)] leading-relaxed">
          {t.pinRecoveryNote}
        </p>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={submitting}
            onClick={onCancel}
            className={`px-4 py-2 rounded-xl bg-surface border border-border text-xs font-bold text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-50 ${
              noAnim ? '' : `cute-press ${speedClass}`
            }`.trim()}
          >
            {t.pinCancelBtn}
          </button>

          <button
            type="submit"
            disabled={submitting || cooldownSeconds > 0}
            className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-bold text-white shadow-lg cursor-pointer disabled:opacity-50 ${
              purpose === 'remove'
                ? 'bg-rose-600 hover:bg-rose-500 shadow-rose-600/25'
                : 'bg-brand-600 hover:bg-brand-500 shadow-brand-600/25'
            } ${noAnim ? '' : `cute-press cute-icon-btn ${speedClass}`}`.trim()}
          >
            <span className={noAnim ? 'inline-flex' : 'inline-flex cute-tilt-hop'}>
              <ShieldCheck size={14} aria-hidden="true" />
            </span>
            <span>{submitLabel}</span>
          </button>
        </div>
      </form>
    </div>
  );
};

export const SafeModePinModal: React.FC = () => {
  const settings = useAppStore((state) => state.settings);
  const addNotification = useAppStore((state) => state.addNotification);

  const open = useContentSafetyStore((state) => state.pinModalOpen);
  const purpose = useContentSafetyStore((state) => state.pinModalPurpose);
  const pendingConfigPatch = useContentSafetyStore((state) => state.pendingConfigPatch);
  const pinCooldownUntil = useContentSafetyStore((state) => state.pinCooldownUntil);
  const closePinModal = useContentSafetyStore((state) => state.closePinModal);
  const toggleSafeMode = useContentSafetyStore((state) => state.toggleSafeMode);
  const updateConfig = useContentSafetyStore((state) => state.updateConfig);

  const [currentPin, setCurrentPin] = useState('');
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [errorText, setErrorText] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);

  const lang: Language = settings?.language || 'pt-BR';
  const t = translations[lang]?.safeMode || translations['pt-BR'].safeMode;
  const noAnim = Boolean(settings?.disableAllAnimations);
  const soundEnabled = settings?.soundEnabled !== false;

  useEffect(() => {
    if (!open) {
      setCurrentPin('');
      setNewPin('');
      setConfirmPin('');
      setErrorText(null);
      setSubmitting(false);
    }
  }, [open, purpose]);

  useEffect(() => {
    if (!pinCooldownUntil) {
      setCooldownSeconds(0);
      return;
    }
    const updateRemaining = () => {
      const rem = Math.max(0, Math.ceil((pinCooldownUntil - Date.now()) / 1000));
      setCooldownSeconds(rem);
    };
    updateRemaining();
    const timer = setInterval(updateRemaining, 500);
    return () => clearInterval(timer);
  }, [pinCooldownUntil]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        e.preventDefault();
        soundEffects.click(soundEnabled);
        closePinModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, closePinModal, soundEnabled]);

  if (!open || !purpose) return null;

  const needsCurrentPin =
    purpose === 'unlock' || purpose === 'change' || purpose === 'remove' || purpose === 'confirm_config';
  const needsNewPin = purpose === 'setup' || purpose === 'change';

  const showError = (msg: string) => {
    setErrorText(msg);
    setErrorKey((k) => k + 1);
    soundEffects.notifyError(soundEnabled);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (cooldownSeconds > 0) {
      showError(t.pinThrottledError.replace('{seconds}', String(cooldownSeconds)));
      return;
    }

    if (needsCurrentPin && (currentPin.length < 4 || currentPin.length > 32)) {
      showError(t.pinLengthError);
      return;
    }
    if (needsNewPin) {
      if (newPin.length < 4 || newPin.length > 32) {
        showError(t.pinLengthError);
        return;
      }
      if (newPin !== confirmPin) {
        showError(t.pinMismatchError);
        return;
      }
    }

    setSubmitting(true);
    setErrorText(null);
    try {
      let res: { ok: boolean; errorCode?: string; retryAfterSeconds?: number; message?: string };
      if (purpose === 'unlock') {
        res = await toggleSafeMode(false, currentPin);
      } else if (purpose === 'setup') {
        res = await updateConfig({ newPin });
      } else if (purpose === 'change') {
        res = await updateConfig({ pin: currentPin, newPin });
      } else if (purpose === 'remove') {
        res = await updateConfig({ pin: currentPin, removePin: true });
      } else if (purpose === 'confirm_config') {
        res = await updateConfig({ ...(pendingConfigPatch || {}), pin: currentPin });
      } else {
        return;
      }

      if (res.ok) {
        soundEffects.notifySuccess(soundEnabled);
        if (purpose === 'unlock') {
          addNotification({
            type: 'info',
            title: t.unlockedToastTitle,
            message: t.unlockedToastDesc,
          });
        } else {
          addNotification({
            type: 'success',
            title: t.pinSectionTitle,
            message: t.policiesSavedToast,
          });
          closePinModal();
        }
        return;
      }

      if (res.errorCode === 'SAFE_MODE_PIN_THROTTLED') {
        const secs = res.retryAfterSeconds ?? Math.max(1, cooldownSeconds);
        showError(t.pinThrottledError.replace('{seconds}', String(secs)));
      } else if (res.errorCode === 'SAFE_MODE_INVALID_PIN') {
        showError(t.pinIncorrectError);
      } else {
        showError(res.message || t.pinIncorrectError);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const displayedError =
    cooldownSeconds > 0
      ? t.pinThrottledError.replace('{seconds}', String(cooldownSeconds))
      : errorText;

  return (
    <ModalPortal>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="safe-mode-pin-modal-title"
        className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/75 backdrop-blur-sm"
        onClick={(e) => {
          if (e.target === e.currentTarget && !submitting) {
            soundEffects.click(soundEnabled);
            closePinModal();
          }
        }}
      >
        <SafeModePinDialogContent
          purpose={purpose}
          lang={lang}
          disableAllAnimations={noAnim}
          modalAnimation={settings?.modalAnimation}
          animationSpeed={settings?.animationSpeed}
          currentPin={currentPin}
          newPin={newPin}
          confirmPin={confirmPin}
          onCurrentPinChange={setCurrentPin}
          onNewPinChange={setNewPin}
          onConfirmPinChange={setConfirmPin}
          displayedError={displayedError}
          errorKey={errorKey}
          submitting={submitting}
          cooldownSeconds={cooldownSeconds}
          onCancel={() => {
            soundEffects.click(soundEnabled);
            closePinModal();
          }}
          onSubmit={handleSubmit}
        />
      </div>
    </ModalPortal>
  );
};
