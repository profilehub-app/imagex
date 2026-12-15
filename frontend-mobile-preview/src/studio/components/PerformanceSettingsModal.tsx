import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Cpu,
  Gauge,
  HardDrive,
  Laptop,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Sparkles,
  X,
} from 'lucide-react';
import {
  tStudio as tS2Studio,
  type StudioLanguage as S2StudioLanguage,
} from '../../i18n/studioTranslations';
import {
  AI_THREADS_MAX,
  AI_THREADS_MIN,
  createSettingsForProfile,
  detectMatchingPreset,
  detectMobileAdaptiveMode,
  getRecommendedSettings,
  inspectSecureContextAndQuota,
  savePerformanceSettings,
  type DiskCacheCap,
  type MobileAdaptiveMode,
  type PreviewResolutionScale,
  type ProxyQualityPreset,
  type SecureContextAndQuotaStatus,
  type StudioPerformanceProfile,
  type StudioPerformanceSettings,
  type TargetFps,
} from '../services/performanceProfiles';

export interface PerformanceSettingsModalProps {
  open: boolean;
  lang?: S2StudioLanguage;
  settings: StudioPerformanceSettings;
  mobileAdaptive?: MobileAdaptiveMode;
  onChange: (next: StudioPerformanceSettings) => void;
  onClose: () => void;
}

const PRESET_ORDER: Array<Exclude<StudioPerformanceProfile, 'custom'>> = [
  'ultra',
  'high',
  'balanced',
  'performance',
];

const RESOLUTION_OPTIONS: PreviewResolutionScale[] = ['1/1', '1/2', '1/4'];
const FPS_OPTIONS: TargetFps[] = [60, 30];
const PROXY_OPTIONS: ProxyQualityPreset[] = ['1080p', '720p', '540p'];
const CACHE_OPTIONS: DiskCacheCap[] = ['10gb', '25gb', '50gb', 'unlimited'];

export const PerformanceSettingsModal: React.FC<PerformanceSettingsModalProps> = ({
  open,
  lang = 'pt-BR',
  settings,
  mobileAdaptive: mobileAdaptiveProp,
  onChange,
  onClose,
}) => {
  const mobileAdaptive = useMemo(
    () => mobileAdaptiveProp ?? detectMobileAdaptiveMode(),
    [mobileAdaptiveProp]
  );

  const [draft, setDraft] = useState<StudioPerformanceSettings>(settings);
  const [rt17Status, setRt17Status] = useState<SecureContextAndQuotaStatus | null>(null);

  useEffect(() => {
    if (open) {
      setDraft(settings);
      void inspectSecureContextAndQuota().then(setRt17Status);
    }
  }, [open, settings]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const updateField = <K extends keyof StudioPerformanceSettings>(
    key: K,
    value: StudioPerformanceSettings[K]
  ) => {
    setDraft((prev) => {
      const nextRaw = { ...prev, [key]: value };
      const matched = detectMatchingPreset(nextRaw);
      return { ...nextRaw, profile: matched };
    });
  };

  const selectPreset = (preset: Exclude<StudioPerformanceProfile, 'custom'>) => {
    setDraft(createSettingsForProfile(preset));
  };

  const handleReset = () => {
    setDraft(getRecommendedSettings(mobileAdaptive));
  };

  const handleApply = () => {
    savePerformanceSettings(draft);
    onChange(draft);
    onClose();
  };

  const platformLabel =
    mobileAdaptive.platform === 'ios_safari_pwa'
      ? tS2Studio(lang, 'studio.perf.platformIosPwa')
      : mobileAdaptive.platform === 'android_pwa'
      ? tS2Studio(lang, 'studio.perf.platformAndroidPwa')
      : tS2Studio(lang, 'studio.perf.platformDesktop');

  const usedMb =
    rt17Status?.storageUsageBytes != null
      ? Math.round(rt17Status.storageUsageBytes / (1024 * 1024))
      : null;
  const quotaMb =
    rt17Status?.storageQuotaBytes != null
      ? Math.round(rt17Status.storageQuotaBytes / (1024 * 1024))
      : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-6 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={tS2Studio(lang, 'studio.perf.modalTitle')}
    >
      <div className="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950 text-zinc-100 shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-zinc-800 bg-zinc-900/80 px-5 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400 border border-sky-500/30">
              <Gauge className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-zinc-100">
                {tS2Studio(lang, 'studio.perf.modalTitle')}
              </h2>
              <p className="text-xs text-zinc-400">
                {tS2Studio(lang, 'studio.perf.modalSubtitle')}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={tS2Studio(lang, 'studio.perf.close')}
            className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {/* Desktop Full-Power vs Mobile Adaptive Banner */}
          {mobileAdaptive.isMobileAdaptive ? (
            <div className="flex items-start gap-3 rounded-xl border border-sky-500/30 bg-sky-500/10 p-3.5 text-xs">
              <Smartphone className="mt-0.5 h-5 w-5 shrink-0 text-sky-400" />
              <div>
                <p className="font-semibold text-sky-200">
                  {tS2Studio(lang, 'studio.perf.mobileAdaptiveTitle', {
                    platform: platformLabel,
                  })}
                </p>
                <p className="mt-0.5 text-sky-200/80">
                  {tS2Studio(lang, 'studio.perf.mobileAdaptiveDesc', {
                    maxVramMb: Math.round(mobileAdaptive.maxVramBytes / (1024 * 1024)),
                    maxVideos: mobileAdaptive.maxActiveVideoElements,
                  })}
                </p>
              </div>
            </div>
          ) : (
            <div className="flex items-start gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3.5 text-xs">
              <Laptop className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
              <div>
                <p className="font-semibold text-emerald-200">
                  {tS2Studio(lang, 'studio.perf.desktopFullPowerTitle')}
                </p>
                <p className="mt-0.5 text-emerald-200/80">
                  {tS2Studio(lang, 'studio.perf.desktopFullPowerDesc')}
                </p>
              </div>
            </div>
          )}

          {/* Game-style Quality Profile Presets */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">
                {tS2Studio(lang, 'studio.perf.profileSection')}
              </h3>
              {draft.profile === 'custom' && (
                <span className="rounded-full border border-violet-500/40 bg-violet-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-violet-300">
                  {tS2Studio(lang, 'studio.perf.profile.custom')}
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
              {PRESET_ORDER.map((preset) => {
                const active = draft.profile === preset;
                const titleKey = `studio.perf.profile.${preset}` as const;
                const descKey = `studio.perf.profile.${preset}Desc` as const;
                return (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => selectPreset(preset)}
                    className={`flex flex-col items-start rounded-xl border p-3 text-left transition ${
                      active
                        ? 'border-sky-400 bg-sky-500/15 shadow-[0_0_0_1px_rgba(56,189,248,0.4)]'
                        : 'border-zinc-800 bg-zinc-900/60 hover:border-zinc-700 hover:bg-zinc-900'
                    }`}
                  >
                    <span className="text-sm font-bold text-zinc-100">
                      {tS2Studio(lang, titleKey)}
                    </span>
                    <span className="mt-1 text-[11px] leading-snug text-zinc-400">
                      {tS2Studio(lang, descKey)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Preview & Playback Controls */}
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3.5">
            <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">
              {tS2Studio(lang, 'studio.perf.previewSection')}
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {/* Preview Resolution */}
              <div>
                <label className="mb-1.5 block text-xs font-medium text-zinc-300">
                  {tS2Studio(lang, 'studio.perf.previewResolution')}
                </label>
                <div className="grid grid-cols-3 gap-1 rounded-lg border border-zinc-800 bg-zinc-950 p-1">
                  {RESOLUTION_OPTIONS.map((res) => (
                    <button
                      key={res}
                      type="button"
                      onClick={() => updateField('previewResolution', res)}
                      className={`rounded-md py-1 font-mono text-xs font-semibold transition ${
                        draft.previewResolution === res
                          ? 'bg-sky-500 text-zinc-950'
                          : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {res}
                    </button>
                  ))}
                </div>
              </div>

              {/* Target FPS */}
              <div>
                <label className="mb-1.5 block text-xs font-medium text-zinc-300">
                  {tS2Studio(lang, 'studio.perf.targetFps')}
                </label>
                <div className="grid grid-cols-2 gap-1 rounded-lg border border-zinc-800 bg-zinc-950 p-1">
                  {FPS_OPTIONS.map((fpsVal) => (
                    <button
                      key={fpsVal}
                      type="button"
                      onClick={() => updateField('targetFps', fpsVal)}
                      className={`rounded-md py-1 font-mono text-xs font-semibold transition ${
                        draft.targetFps === fpsVal
                          ? 'bg-sky-500 text-zinc-950'
                          : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {tS2Studio(lang, 'studio.perf.fpsOption', { fps: fpsVal })}
                    </button>
                  ))}
                </div>
              </div>

              {/* Proxy Quality */}
              <div>
                <label className="mb-1.5 block text-xs font-medium text-zinc-300">
                  {tS2Studio(lang, 'studio.perf.proxyQuality')}
                </label>
                <div className="grid grid-cols-3 gap-1 rounded-lg border border-zinc-800 bg-zinc-950 p-1">
                  {PROXY_OPTIONS.map((pq) => (
                    <button
                      key={pq}
                      type="button"
                      onClick={() => updateField('proxyQuality', pq)}
                      className={`rounded-md py-1 font-mono text-xs font-semibold transition ${
                        draft.proxyQuality === pq
                          ? 'bg-sky-500 text-zinc-950'
                          : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {pq}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* Individual Feature Toggles */}
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-2.5">
            <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-zinc-400">
              <Sparkles className="h-3.5 w-3.5 text-sky-400" />
              {tS2Studio(lang, 'studio.perf.effectsSection')}
            </h3>

            {(
              [
                ['realtimeEffects', 'studio.perf.toggleRealtimeEffects'],
                ['shadowsAndGlow', 'studio.perf.toggleShadowsGlow'],
                ['scopesEnabled', 'studio.perf.toggleScopes'],
                ['dynamicScrubDegradation', 'studio.perf.toggleDynamicScrub'],
              ] as const
            ).map(([field, labelKey]) => {
              const checked = draft[field];
              return (
                <label
                  key={field}
                  className="flex items-center justify-between gap-3 rounded-lg border border-zinc-800/80 bg-zinc-950/70 px-3 py-2 text-xs cursor-pointer hover:border-zinc-700"
                >
                  <span className="text-zinc-200">{tS2Studio(lang, labelKey)}</span>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) => updateField(field, e.target.checked)}
                    className="h-4 w-4 accent-sky-500 cursor-pointer"
                  />
                </label>
              );
            })}
          </div>

          {/* AI Threads & Disk Cache Cap */}
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-4">
            <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-zinc-400">
              <Cpu className="h-3.5 w-3.5 text-sky-400" />
              {tS2Studio(lang, 'studio.perf.computeSection')}
            </h3>

            {/* AI Threads 2..16 */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="text-zinc-300">
                  {tS2Studio(lang, 'studio.perf.aiThreads')}
                </span>
                <span className="font-mono font-semibold text-sky-300">
                  {tS2Studio(lang, 'studio.perf.aiThreadsValue', { count: draft.aiThreads })}
                </span>
              </div>
              <input
                type="range"
                min={AI_THREADS_MIN}
                max={AI_THREADS_MAX}
                step={1}
                value={draft.aiThreads}
                onChange={(e) => updateField('aiThreads', parseInt(e.target.value, 10))}
                className="w-full accent-sky-400 cursor-pointer"
              />
            </div>

            {/* Disk Cache Cap */}
            <div>
              <label className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-zinc-300">
                <HardDrive className="h-3.5 w-3.5 text-zinc-400" />
                {tS2Studio(lang, 'studio.perf.diskCacheCap')}
              </label>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                {CACHE_OPTIONS.map((cap) => {
                  const key = `studio.perf.cache.${cap}` as const;
                  const active = draft.diskCacheCap === cap;
                  return (
                    <button
                      key={cap}
                      type="button"
                      onClick={() => updateField('diskCacheCap', cap)}
                      className={`rounded-lg border py-1.5 text-xs font-semibold transition ${
                        active
                          ? 'border-sky-400 bg-sky-500/20 text-sky-200'
                          : 'border-zinc-800 bg-zinc-950 text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {tS2Studio(lang, key)}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* RT-17: HTTP LAN / Secure Context & PWA Storage Quota Guard */}
          {rt17Status && (
            <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 space-y-3">
              <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-400">
                {tS2Studio(lang, 'studio.perf.securitySection')}
              </h3>

              {rt17Status.isSecureContext ? (
                <div className="flex items-center gap-2 text-xs text-emerald-300">
                  <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-400" />
                  <span>{tS2Studio(lang, 'studio.perf.secureContextOk')}</span>
                </div>
              ) : (
                <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/15 p-3 text-xs text-amber-200">
                  <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                  <div>
                    <p className="font-semibold">
                      {tS2Studio(lang, 'studio.perf.httpLanWarningTitle')}
                    </p>
                    <p className="mt-0.5 text-amber-200/85">
                      {tS2Studio(lang, 'studio.perf.httpLanWarningDesc', {
                        apis:
                          rt17Status.missingSecureApis.length > 0
                            ? rt17Status.missingSecureApis.join(', ')
                            : 'SharedArrayBuffer / OPFS / CacheStorage',
                      })}
                    </p>
                  </div>
                </div>
              )}

              {/* PWA Quota */}
              <div className="space-y-1.5 text-xs">
                <div className="flex items-center justify-between text-zinc-300">
                  <span>{tS2Studio(lang, 'studio.perf.quotaLabel')}</span>
                  {usedMb !== null && quotaMb !== null && rt17Status.storageUsagePercent !== null ? (
                    <span className="font-mono text-zinc-200">
                      {tS2Studio(lang, 'studio.perf.quotaUsage', {
                        usedMb,
                        quotaMb,
                        percent: rt17Status.storageUsagePercent,
                      })}
                    </span>
                  ) : (
                    <span className="text-zinc-500">
                      {tS2Studio(lang, 'studio.perf.quotaUnavailable')}
                    </span>
                  )}
                </div>

                {rt17Status.storageUsagePercent !== null && (
                  <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-950 border border-zinc-800">
                    <div
                      className={`h-full transition-all ${
                        rt17Status.isQuotaCritical ? 'bg-red-500' : 'bg-sky-500'
                      }`}
                      style={{ width: `${Math.min(100, rt17Status.storageUsagePercent)}%` }}
                    />
                  </div>
                )}

                {rt17Status.isQuotaCritical && (
                  <div className="flex items-center gap-1.5 text-red-300">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    <span>{tS2Studio(lang, 'studio.perf.quotaCritical')}</span>
                  </div>
                )}

                {rt17Status.isPersisted !== null && (
                  <p className="text-[11px] text-zinc-400">
                    {rt17Status.isPersisted
                      ? tS2Studio(lang, 'studio.perf.quotaPersisted')
                      : tS2Studio(lang, 'studio.perf.quotaBestEffort')}
                  </p>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800 bg-zinc-900/80 px-5 py-3.5">
          <button
            type="button"
            onClick={handleReset}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            {tS2Studio(lang, 'studio.perf.resetRecommended')}
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-800 bg-zinc-950 px-4 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-900"
            >
              {tS2Studio(lang, 'studio.perf.close')}
            </button>
            <button
              type="button"
              onClick={handleApply}
              className="rounded-lg bg-sky-500 px-4 py-2 text-xs font-bold text-zinc-950 shadow-sm transition hover:bg-sky-400"
            >
              {tS2Studio(lang, 'studio.perf.applyAndClose')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default PerformanceSettingsModal;
