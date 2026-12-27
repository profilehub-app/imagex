import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Eye,
  FolderLock,
  Globe,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { IconBadge } from '../common/IconBadge';
import { SafeModeToggleView } from '../common/SafeModeToggleButton';
import { useAppStore } from '../../store/useAppStore';
import { PinModalPurpose, useContentSafetyStore } from '../../store/useContentSafetyStore';
import { translations } from '../../i18n/translations';
import { getSpeedClass, getViewTransitionClass } from '../../services/motionConfig';
import { shouldHideKeyboardShortcuts, useClientPlatform } from '../../services/clientPlatform';
import { PcServerAdvancedSection } from '../common/PcServerAdvancedSection';
import { backendApi } from '../../services/realApi';
import { soundEffects } from '../../services/soundEffects';
import type {
  AnimationSpeed,
  ContentSafetyAuditVisiblePayload,
  ContentSafetyEntityType,
  ContentSafetyLearnedDomainEntry,
  ContentSafetyOverrideValue,
  ContentSafetyPolicies,
  ContentSafetyVisualStatus,
  Language,
  ViewTransitionAnimation,
} from '../../types';

export type OverrideManagerTab =
  | 'folders'
  | 'playlists'
  | 'albums'
  | 'videos'
  | 'creators'
  | 'sourcesDomains'
  | 'detectedSites';

interface OverrideDisplayRow {
  entityType: ContentSafetyEntityType;
  entityId: string;
  state: 'nsfw' | 'sfw';
}

export interface SafeModeSettingsPanelProps {
  enabled: boolean;
  pinEnabled: boolean;
  startLockedOnBoot: boolean;
  policies: ContentSafetyPolicies;
  osFileHidingSupported: boolean;
  overrides: Record<ContentSafetyEntityType, Record<string, 'nsfw' | 'sfw'>>;
  learnedDomains: Record<string, ContentSafetyLearnedDomainEntry>;
  lang: Language;
  disableAllAnimations: boolean;
  viewTransitionAnimation?: ViewTransitionAnimation;
  animationSpeed?: AnimationSpeed;
  busy?: boolean;
  savedPulse?: boolean;
  policiesOpen: boolean;
  activeTab: OverrideManagerTab;
  onToggleSafeMode: () => void;
  onToggleStartLocked: (next: boolean) => void;
  onOpenPinAction: (purpose: PinModalPurpose) => void;
  onUpdatePolicy: <K extends keyof ContentSafetyPolicies>(
    key: K,
    value: ContentSafetyPolicies[K]
  ) => void;
  onTogglePoliciesOpen: () => void;
  onSelectTab: (tab: OverrideManagerTab) => void;
  onSetOverride: (
    entityType: ContentSafetyEntityType,
    entityId: string,
    state: ContentSafetyOverrideValue
  ) => void;
  onDeleteLearnedDomain: (domain: string) => void;
  visualStatus?: ContentSafetyVisualStatus | null;
  visualBusy?: boolean;
  auditData?: ContentSafetyAuditVisiblePayload | null;
  auditBusy?: boolean;
  onDownloadVisualModel?: () => void;
  onScanVisual?: () => void;
  onDeleteVisualModel?: () => void;
  onRefreshAudit?: () => void;
  onScanLibraryDomains?: () => void;
}

interface PolicySwitchRowProps {
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  noAnim: boolean;
  speedClass: string;
  onToggle: (next: boolean) => void;
}

const PolicySwitchRow: React.FC<PolicySwitchRowProps> = ({
  label,
  description,
  checked,
  disabled = false,
  noAnim,
  speedClass,
  onToggle,
}) => (
  <div className="flex items-start justify-between gap-4 rounded-2xl safe-surface-card border border-border p-3.5">
    <div className="min-w-0 space-y-0.5">
      <div className="text-xs font-bold text-[var(--text-primary)]">{label}</div>
      <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">{description}</p>
    </div>
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onToggle(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500 ${
        checked
          ? 'bg-brand-600 border-brand-500'
          : 'bg-surface border-border'
      } ${noAnim ? '' : `cute-press ${speedClass}`}`.trim()}
    >
      <span
        className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
          checked ? 'translate-x-5' : 'translate-x-1'
        }`}
      />
    </button>
  </div>
);

function getRowsForTab(
  tab: OverrideManagerTab,
  overrides: Record<ContentSafetyEntityType, Record<string, 'nsfw' | 'sfw'>>
): OverrideDisplayRow[] {
  const mapEntries = (entityType: ContentSafetyEntityType): OverrideDisplayRow[] =>
    Object.entries(overrides[entityType] || {}).map(([entityId, state]) => ({
      entityType,
      entityId,
      state,
    }));

  switch (tab) {
    case 'folders':
      return [...mapEntries('albumFolders'), ...mapEntries('videoFolders')];
    case 'playlists':
      return mapEntries('playlists');
    case 'albums':
      return mapEntries('albums');
    case 'videos':
      return mapEntries('videos');
    case 'creators':
      return mapEntries('creators');
    case 'sourcesDomains':
      return [...mapEntries('sources'), ...mapEntries('domains'), ...mapEntries('directories')];
    case 'detectedSites':
    default:
      return [];
  }
}

export const SafeModeSettingsPanel: React.FC<SafeModeSettingsPanelProps> = ({
  enabled,
  pinEnabled,
  startLockedOnBoot,
  policies,
  osFileHidingSupported,
  overrides,
  learnedDomains,
  lang,
  disableAllAnimations,
  viewTransitionAnimation,
  animationSpeed,
  busy = false,
  savedPulse = false,
  policiesOpen,
  activeTab,
  onToggleSafeMode,
  onToggleStartLocked,
  onOpenPinAction,
  onUpdatePolicy,
  onTogglePoliciesOpen,
  onSelectTab,
  onSetOverride,
  onDeleteLearnedDomain,
  visualStatus = null,
  visualBusy = false,
  auditData = null,
  auditBusy = false,
  onDownloadVisualModel,
  onScanVisual,
  onDeleteVisualModel,
  onRefreshAudit,
  onScanLibraryDomains,
}) => {
  const platform = useClientPlatform();
  const hideKeyboardShortcuts = shouldHideKeyboardShortcuts(platform);
  const t = translations[lang]?.safeMode || translations['pt-BR'].safeMode;
  const noAnim = Boolean(disableAllAnimations);
  const speedClass = noAnim ? '' : getSpeedClass(animationSpeed);
  const panelAnimClass = getViewTransitionClass(viewTransitionAnimation, noAnim);

  const pressCls = noAnim ? '' : `cute-press ${speedClass}`;
  const iconBtnCls = noAnim ? '' : `cute-press cute-icon-btn ${speedClass}`;
  const rowBtnCls = noAnim ? '' : `cute-row-btn ${speedClass}`;
  const headerRowCls = noAnim ? '' : `cute-header-row ${speedClass}`;
  const tiltHopCls = noAnim ? 'inline-flex' : 'inline-flex cute-tilt-hop';
  const chevronHopCls = noAnim ? 'inline-flex shrink-0' : 'inline-flex shrink-0 cute-chevron-hop';
  const cardLiftCls = noAnim ? '' : 'cute-card-lift';
  const badgePopCls = noAnim ? '' : 'cute-badge-pop';

  const tabItems: Array<{ id: OverrideManagerTab; label: string; count: number }> = [
    { id: 'folders', label: t.overrideTabFolders, count: getRowsForTab('folders', overrides).length },
    { id: 'playlists', label: t.overrideTabPlaylists, count: getRowsForTab('playlists', overrides).length },
    { id: 'albums', label: t.overrideTabAlbums, count: getRowsForTab('albums', overrides).length },
    { id: 'videos', label: t.overrideTabVideos, count: getRowsForTab('videos', overrides).length },
    { id: 'creators', label: t.overrideTabCreators, count: getRowsForTab('creators', overrides).length },
    {
      id: 'sourcesDomains',
      label: t.overrideTabSourcesDomains,
      count: getRowsForTab('sourcesDomains', overrides).length,
    },
    {
      id: 'detectedSites',
      label: t.overrideTabDetectedSites,
      count: Object.keys(learnedDomains || {}).length,
    },
  ];

  const activeRows = getRowsForTab(activeTab, overrides);
  const learnedEntries = Object.entries(learnedDomains || {});

  return (
    <section
      aria-labelledby="safe-mode-settings-heading"
      className="glass-panel safe-surface-panel p-4 sm:p-6 rounded-3xl border border-border space-y-5"
    >
      {/* Header + Master Toggle */}
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
        <div className="flex items-start gap-3 min-w-0">
          <IconBadge
            icon={
              enabled ? (
                <ShieldCheck size={16} className="text-emerald-400" />
              ) : (
                <Shield size={16} className="text-brand-400" />
              )
            }
            variant={enabled ? 'cyan' : 'neon'}
            size="md"
          />
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              <h3
                id="safe-mode-settings-heading"
                className="font-extrabold text-sm text-[var(--text-primary)]"
              >
                {t.sectionTitle}
              </h3>
              {savedPulse && (
                <span
                  aria-hidden="true"
                  className={`relative inline-flex items-center text-emerald-500 ${
                    noAnim ? '' : 'bookmark-boing'
                  }`}
                >
                  {!noAnim && (
                    <span className="absolute -inset-1 rounded-full bg-emerald-400/25 cute-halo-pulse pointer-events-none" />
                  )}
                  <CheckCircle2 size={14} />
                </span>
              )}
            </div>
            <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
              {t.sectionDesc}
            </p>
            {!hideKeyboardShortcuts && (
              <p className="text-[11px] font-mono text-[var(--text-muted)]">{t.shortcutHint}</p>
            )}
          </div>
        </div>

        <SafeModeToggleView
          variant="toolbar"
          enabled={enabled}
          pinEnabled={pinEnabled}
          disabled={busy}
          lang={lang}
          disableAllAnimations={noAnim}
          animationSpeed={animationSpeed}
          onClick={onToggleSafeMode}
        />
      </div>

      {/* Boot Policy & PIN Card */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
        <PolicySwitchRow
          label={t.startLockedLabel}
          description={t.startLockedDesc}
          checked={startLockedOnBoot}
          disabled={busy}
          noAnim={noAnim}
          speedClass={speedClass}
          onToggle={onToggleStartLocked}
        />

        <div className="rounded-2xl safe-surface-card border border-border p-3.5 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <div className="text-xs font-bold text-[var(--text-primary)] flex items-center gap-1.5">
                <KeyRound size={13} className="text-brand-500 shrink-0" aria-hidden="true" />
                <span>{t.pinSectionTitle}</span>
              </div>
              <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                {pinEnabled ? t.pinConfiguredDesc : t.pinUnconfiguredDesc}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!pinEnabled ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => onOpenPinAction('setup')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-brand-600 hover:bg-brand-500 text-xs font-bold text-white shadow cursor-pointer disabled:opacity-50 ${iconBtnCls}`.trim()}
              >
                <span className={tiltHopCls}>
                  <Lock size={13} aria-hidden="true" />
                </span>
                <span>{t.pinConfigureBtn}</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onOpenPinAction('change')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-surface border border-border hover:border-brand-500/40 text-xs font-bold text-[var(--text-primary)] cursor-pointer disabled:opacity-50 ${iconBtnCls}`.trim()}
                >
                  <span className={tiltHopCls}>
                    <KeyRound size={13} className="text-brand-500" aria-hidden="true" />
                  </span>
                  <span>{t.pinChangeBtn}</span>
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onOpenPinAction('remove')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-500/15 border border-rose-500/40 hover:bg-rose-500/20 text-xs font-bold text-rose-500 cursor-pointer disabled:opacity-50 ${iconBtnCls}`.trim()}
                >
                  <span className={tiltHopCls}>
                    <Trash2 size={13} aria-hidden="true" />
                  </span>
                  <span>{t.pinRemoveBtn}</span>
                </button>
              </>
            )}
          </div>

          <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
            {t.pinRecoveryNote}
          </p>
        </div>
      </div>

      {/* Collapsible Advanced Safe Mode Policies */}
      <div className={policiesOpen ? 'rounded-2xl safe-surface-subtle border border-border' : ''}>
        <button
          type="button"
          aria-expanded={policiesOpen}
          onClick={onTogglePoliciesOpen}
          className={`w-full flex items-center justify-between gap-3 px-4 py-3 text-left safe-surface-hover transition-colors cursor-pointer ${
            policiesOpen
              ? `rounded-t-2xl ${headerRowCls}`
              : `rounded-2xl safe-surface-subtle border border-border safe-focus-border ${rowBtnCls}`
          }`.trim()}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <span className={`${tiltHopCls} shrink-0`}>
              <SlidersHorizontal size={15} className="text-brand-500" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <div className="text-xs font-bold text-[var(--text-primary)]">
                {t.advancedPoliciesTitle}
              </div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                {t.advancedPoliciesSubtitle}
              </div>
            </div>
          </div>
          <span className={chevronHopCls}>
            {policiesOpen ? (
              <ChevronUp size={16} className="text-[var(--text-secondary)] shrink-0" aria-hidden="true" />
            ) : (
              <ChevronDown size={16} className="text-[var(--text-secondary)] shrink-0" aria-hidden="true" />
            )}
          </span>
        </button>

        {policiesOpen && (
          <div className={`p-4 pt-2 space-y-3 border-t border-border ${panelAnimClass} ${speedClass}`.trim()}>
            <PolicySwitchRow
              label={t.policyAllowSafeAssetsLabel}
              description={t.policyAllowSafeAssetsDesc}
              checked={policies.allowRemoteAssetsForSafeOverrides}
              disabled={busy}
              noAnim={noAnim}
              speedClass={speedClass}
              onToggle={(next) => onUpdatePolicy('allowRemoteAssetsForSafeOverrides', next)}
            />

            {/* Mixed Container Delete Policy */}
            <div className="rounded-2xl safe-surface-card border border-border p-3.5 space-y-2.5">
              <div className="space-y-0.5">
                <div className="text-xs font-bold text-[var(--text-primary)]">
                  {t.policyMixedDeleteLabel}
                </div>
                <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  {t.policyMixedDeleteDesc}
                </p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {(
                  [
                    { value: 'preserve_hidden', label: t.policyMixedDeletePreserve },
                    { value: 'block_while_locked', label: t.policyMixedDeleteBlock },
                  ] as const
                ).map((opt) => {
                  const selected = policies.mixedContainerDeletePolicy === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={busy}
                      aria-pressed={selected}
                      onClick={() => onUpdatePolicy('mixedContainerDeletePolicy', opt.value)}
                      className={`px-3 py-2 rounded-xl border text-left text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-50 ${
                        selected
                          ? 'bg-brand-500/15 border-brand-500 text-[var(--text-primary)]'
                          : 'bg-surface border-border text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      } ${rowBtnCls}`.trim()}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <PolicySwitchRow
              label={t.policyStrictConnectorsLabel}
              description={t.policyStrictConnectorsDesc}
              checked={policies.strictUnratedConnectors}
              disabled={busy}
              noAnim={noAnim}
              speedClass={speedClass}
              onToggle={(next) => onUpdatePolicy('strictUnratedConnectors', next)}
            />

            {!hideKeyboardShortcuts && (
              <PolicySwitchRow
                label={t.policyQuickShortcutLabel}
                description={t.policyQuickShortcutDesc}
                checked={policies.quickLockShortcutEnabled}
                disabled={busy}
                noAnim={noAnim}
                speedClass={speedClass}
                onToggle={(next) => onUpdatePolicy('quickLockShortcutEnabled', next)}
              />
            )}

            <PolicySwitchRow
              label={t.policyAllowMusicHubLabel}
              description={t.policyAllowMusicHubDesc}
              checked={policies.allowMusicHubInSafeMode !== false}
              disabled={busy}
              noAnim={noAnim}
              speedClass={speedClass}
              onToggle={(next) => onUpdatePolicy('allowMusicHubInSafeMode', next)}
            />

            {/* OS File Hiding Mode (host PC OS setting) */}
            <PcServerAdvancedSection testId="safemode-pc-os-hiding-advanced">
              <div className="rounded-2xl safe-surface-card border border-border p-3.5 space-y-2.5">
                <div className="flex items-start gap-2">
                  <FolderLock size={14} className="text-brand-500 shrink-0 mt-0.5" aria-hidden="true" />
                  <div className="space-y-0.5 min-w-0">
                    <div className="text-xs font-bold text-[var(--text-primary)]">
                      {t.policyOsHidingLabel}
                    </div>
                    <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                      {t.policyOsHidingDesc}
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {(
                    [
                      { value: 'hidden_and_system', label: t.policyOsHidingHiddenSystem },
                      { value: 'hidden_only', label: t.policyOsHidingHiddenOnly },
                      { value: 'off', label: t.policyOsHidingOff },
                    ] as const
                  ).map((opt) => {
                    const selected = policies.osFileHidingMode === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        disabled={busy || !osFileHidingSupported}
                        aria-pressed={selected}
                        onClick={() => onUpdatePolicy('osFileHidingMode', opt.value)}
                        className={`px-3 py-2 rounded-xl border text-center text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-50 ${
                          selected
                            ? 'bg-brand-500/15 border-brand-500 text-[var(--text-primary)]'
                            : 'bg-surface border-border text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        } ${rowBtnCls}`.trim()}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>

                {!osFileHidingSupported && (
                  <p className="text-[11px] font-semibold text-amber-500">
                    {t.policyOsUnsupportedNotice}
                  </p>
                )}
              </div>
            </PcServerAdvancedSection>

            <PolicySwitchRow
              label={t.policyHideUnattributedLocalLabel}
              description={t.policyHideUnattributedLocalDesc}
              checked={Boolean(policies.hideUnattributedLocalMedia)}
              disabled={busy}
              noAnim={noAnim}
              speedClass={speedClass}
              onToggle={(next) => onUpdatePolicy('hideUnattributedLocalMedia', next)}
            />

            {/* Optional On-Demand Local Visual Classifier */}
            <div className="rounded-2xl safe-surface-card border border-border p-3.5 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex items-start gap-2 min-w-0">
                  <Sparkles size={14} className="text-brand-500 shrink-0 mt-0.5" aria-hidden="true" />
                  <div className="space-y-0.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-bold text-[var(--text-primary)]">
                        {t.visualClassifierTitle}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full bg-brand-500/15 border border-brand-500/30 text-[10px] font-bold text-brand-400 ${badgePopCls}`.trim()}
                      >
                        {t.visualClassifierBadge}
                      </span>
                    </div>
                    <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                      {t.visualClassifierDesc}
                    </p>
                  </div>
                </div>
              </div>

              {visualStatus && !visualStatus.runtimeAvailable && (
                <p className="text-[11px] font-semibold text-amber-500">
                  {t.visualRuntimeMissingNotice}
                </p>
              )}

              {!visualStatus?.modelInstalled ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={busy || visualBusy || Boolean(visualStatus?.downloading)}
                      onClick={() => onDownloadVisualModel?.()}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-brand-500/15 border border-brand-500/40 text-xs font-bold text-brand-400 hover:bg-brand-500/20 disabled:opacity-50 cursor-pointer ${pressCls}`.trim()}
                    >
                      {visualStatus?.downloading ? (
                        <Loader2 size={13} className={noAnim ? '' : 'animate-spin'} aria-hidden="true" />
                      ) : (
                        <Download size={13} aria-hidden="true" />
                      )}
                      <span>
                        {visualStatus?.downloading
                          ? `${t.visualDownloadingLabel} ${Math.round((visualStatus.downloadProgress ?? 0) * 100)}%`
                          : t.visualDownloadBtn}
                      </span>
                    </button>
                  </div>
                  {visualStatus?.downloadError && (
                    <p className="text-[11px] font-semibold text-rose-500">
                      {visualStatus.downloadError}
                    </p>
                  )}
                </div>
              ) : (
                <div className="space-y-3">
                  <PolicySwitchRow
                    label={t.visualEnableLabel}
                    description={t.visualEnableDesc}
                    checked={Boolean(policies.visualClassifierEnabled)}
                    disabled={busy}
                    noAnim={noAnim}
                    speedClass={speedClass}
                    onToggle={(next) => onUpdatePolicy('visualClassifierEnabled', next)}
                  />

                  <div className="space-y-1.5">
                    <div className="text-[11px] font-bold text-[var(--text-primary)]">
                      {t.visualThresholdLabel}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      {(
                        [
                          { value: 0.7, label: t.visualThresholdStrict },
                          { value: 0.8, label: t.visualThresholdBalanced },
                          { value: 0.9, label: t.visualThresholdConservative },
                        ] as const
                      ).map((opt) => {
                        const selected = Math.abs((policies.visualClassifierThreshold ?? 0.8) - opt.value) < 0.02;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            disabled={busy}
                            aria-pressed={selected}
                            onClick={() => onUpdatePolicy('visualClassifierThreshold', opt.value)}
                            className={`px-3 py-1.5 rounded-xl border text-center text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-50 ${
                              selected
                                ? 'bg-brand-500/15 border-brand-500 text-[var(--text-primary)]'
                                : 'bg-surface border-border text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                            } ${rowBtnCls}`.trim()}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      {t.visualStatsLabel
                        .replace('{cached}', String(visualStatus.cachedCount))
                        .replace('{flagged}', String(visualStatus.flaggedCount))}
                      {visualStatus.scanning && visualStatus.scanTotal > 0
                        ? ` (${visualStatus.scanProcessed}/${visualStatus.scanTotal})`
                        : ''}
                      {visualStatus.modelSizeBytes > 0
                        ? ` · ${(visualStatus.modelSizeBytes / (1024 * 1024)).toFixed(1)} MB`
                        : ''}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={
                          busy ||
                          visualBusy ||
                          enabled ||
                          !visualStatus.runtimeAvailable ||
                          Boolean(visualStatus.scanning)
                        }
                        onClick={() => onScanVisual?.()}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-brand-500/15 border border-brand-500/40 text-xs font-bold text-brand-400 hover:bg-brand-500/20 disabled:opacity-50 cursor-pointer ${pressCls}`.trim()}
                      >
                        {visualStatus.scanning ? (
                          <Loader2 size={12} className={noAnim ? '' : 'animate-spin'} aria-hidden="true" />
                        ) : (
                          <Eye size={12} aria-hidden="true" />
                        )}
                        <span>
                          {visualStatus.scanning ? t.visualScanningLabel : t.visualScanBtn}
                        </span>
                      </button>
                      <button
                        type="button"
                        disabled={busy || visualBusy || enabled || Boolean(visualStatus.scanning)}
                        onClick={() => onDeleteVisualModel?.()}
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-rose-500/10 border border-rose-500/35 text-xs font-bold text-rose-500 hover:bg-rose-500/15 disabled:opacity-50 cursor-pointer ${pressCls}`.trim()}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                        <span>{t.visualRemoveBtn}</span>
                      </button>
                    </div>
                  </div>
                  {enabled && (
                    <p className="text-[11px] text-[var(--text-secondary)]">
                      {t.visualLockedActionsHint}
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Overrides & Detected Sites Manager (hidden while locked) */}
      <div className="rounded-2xl safe-surface-subtle border border-border p-4 space-y-4">
        <div className="flex items-center gap-2">
          <ShieldAlert size={15} className="text-brand-500 shrink-0" aria-hidden="true" />
          <h4 className="text-xs font-extrabold text-[var(--text-primary)]">
            {t.overrideManagerTitle}
          </h4>
        </div>

        {enabled ? (
          <div className="rounded-xl bg-surface border border-border px-3.5 py-3 text-xs text-[var(--text-secondary)] flex items-center gap-2">
            <Lock size={14} className="text-emerald-500 shrink-0" aria-hidden="true" />
            <span>{t.overrideManagerLockedHint}</span>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap gap-1.5" role="tablist">
              {tabItems.map((tab) => {
                const isActive = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => onSelectTab(tab.id)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-[11px] font-bold transition-colors cursor-pointer ${
                      isActive
                        ? 'bg-brand-500/15 border-brand-500 text-[var(--text-primary)]'
                        : 'bg-surface border-border text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    } ${pressCls}`.trim()}
                  >
                    <span>{tab.label}</span>
                    <span
                      className={`px-1.5 py-0.2 rounded-full text-[10px] font-mono bg-surface-elevated border border-border ${badgePopCls}`.trim()}
                    >
                      {tab.count}
                    </span>
                  </button>
                );
              })}
            </div>

            {activeTab === 'detectedSites' ? (
              learnedEntries.length === 0 ? (
                <p className="text-xs text-[var(--text-secondary)] py-2">{t.overrideDetectedEmpty}</p>
              ) : (
                <div className="space-y-2 max-h-72 overflow-y-auto overflow-x-hidden custom-scrollbar px-1 py-1">
                  {learnedEntries.map(([domain, meta]) => (
                    <div
                      key={domain}
                      className={`rounded-xl bg-surface border border-border p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 ${cardLiftCls}`.trim()}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-1.5 text-xs font-bold text-[var(--text-primary)] truncate">
                          <Globe size={13} className="text-brand-500 shrink-0" aria-hidden="true" />
                          <span className="truncate">{domain}</span>
                        </div>
                        <div className="text-[11px] text-[var(--text-secondary)] truncate">
                          {t.overrideReasonPrefix}: {meta.reason}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onSetOverride('domains', domain, 'sfw')}
                          className={`px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-[11px] font-bold text-emerald-500 cursor-pointer ${pressCls}`.trim()}
                        >
                          {t.overrideMarkSafe}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onDeleteLearnedDomain(domain)}
                          className={`px-2.5 py-1 rounded-lg bg-rose-500/15 border border-rose-500/40 text-[11px] font-bold text-rose-500 cursor-pointer ${pressCls}`.trim()}
                        >
                          {t.overrideRemoveBtn}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )
            ) : activeRows.length === 0 ? (
              <p className="text-xs text-[var(--text-secondary)] py-2">{t.overrideEmptyTab}</p>
            ) : (
              <div className="space-y-2 max-h-72 overflow-y-auto overflow-x-hidden custom-scrollbar px-1 py-1">
                {activeRows.map((row) => {
                  const isNsfw = row.state === 'nsfw';
                  return (
                    <div
                      key={`${row.entityType}:${row.entityId}`}
                      className={`rounded-xl bg-surface border border-border p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 ${cardLiftCls}`.trim()}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold border shrink-0 ${
                            isNsfw
                              ? 'bg-rose-500/15 border-rose-500/40 text-rose-500'
                              : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-500'
                          } ${badgePopCls}`.trim()}
                        >
                          {isNsfw ? t.overrideBadgeNsfw : t.overrideBadgeManualSafe}
                        </span>
                        <span className="text-xs font-mono text-[var(--text-primary)] truncate">
                          {row.entityId}
                        </span>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            onSetOverride(row.entityType, row.entityId, isNsfw ? 'sfw' : 'nsfw')
                          }
                          className={`px-2.5 py-1 rounded-lg bg-surface-elevated border border-border text-[11px] font-bold text-[var(--text-primary)] hover:border-brand-500/40 cursor-pointer ${pressCls}`.trim()}
                        >
                          {isNsfw ? t.overrideMarkSafe : t.overrideMarkNsfw}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onSetOverride(row.entityType, row.entityId, 'auto')}
                          className={`px-2.5 py-1 rounded-lg bg-surface-elevated border border-border text-[11px] font-semibold text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer ${pressCls}`.trim()}
                        >
                          {t.overrideResetAuto}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Safe Mode Audit Panel (visible only while unlocked) */}
      {!enabled && (
        <div className="rounded-2xl safe-surface-subtle border border-border p-4 space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex items-start gap-2 min-w-0">
              <Eye size={15} className="text-brand-500 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-0.5 min-w-0">
                <h4 className="text-xs font-extrabold text-[var(--text-primary)]">
                  {t.auditTitle}
                </h4>
                <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                  {t.auditDesc}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full w-full sm:w-auto">
              <button
                type="button"
                disabled={busy || auditBusy}
                onClick={() => onScanLibraryDomains?.()}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-surface border border-border text-xs font-bold text-[var(--text-primary)] hover:border-brand-500/40 disabled:opacity-50 cursor-pointer ${pressCls}`.trim()}
              >
                <Globe size={12} aria-hidden="true" />
                <span>{t.auditScanDomainsBtn}</span>
              </button>
              <button
                type="button"
                disabled={busy || auditBusy}
                onClick={() => onRefreshAudit?.()}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-brand-500/15 border border-brand-500/40 text-xs font-bold text-brand-400 hover:bg-brand-500/20 disabled:opacity-50 cursor-pointer ${pressCls}`.trim()}
              >
                {auditBusy ? (
                  <Loader2 size={12} className={noAnim ? '' : 'animate-spin'} aria-hidden="true" />
                ) : (
                  <RefreshCw size={12} aria-hidden="true" />
                )}
                <span>{t.auditRunBtn}</span>
              </button>
            </div>
          </div>

          {!auditData ? (
            <p className="text-xs text-[var(--text-secondary)]">{t.auditEmptyLabel}</p>
          ) : (
            <div className="space-y-3">
              {!auditData.connectorsLoaded && (
                <p className="text-[11px] font-semibold text-amber-500">
                  {t.auditConnectorsMissingNotice}
                </p>
              )}

              <div className="rounded-xl bg-surface border border-border px-3 py-2 text-xs font-semibold text-[var(--text-primary)]">
                {t.auditSummaryLabel
                  .replace('{videos}', String(auditData.totalVisibleVideos))
                  .replace('{albums}', String(auditData.totalVisibleAlbums))}
              </div>

              {auditData.videoFolders.length > 0 && (
                <div className="space-y-1.5 max-h-56 overflow-y-auto custom-scrollbar pr-1">
                  {auditData.videoFolders.map((folder) => (
                    <div
                      key={`audit-vf:${folder.name}`}
                      className={`rounded-xl bg-surface border border-border px-3 py-2 flex flex-wrap items-center justify-between gap-2 ${cardLiftCls}`.trim()}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xs font-semibold text-[var(--text-primary)] truncate">
                          {folder.name}
                        </span>
                        <span className="text-[11px] text-[var(--text-secondary)]">
                          ({folder.visibleCount} · {folder.unattributedCount}{' '}
                          {lang === 'pt-BR' ? 'sem origem' : 'unattributed'})
                        </span>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onSetOverride('videoFolders', folder.name, 'nsfw')}
                        className={`px-2.5 py-1 rounded-lg bg-rose-500/15 border border-rose-500/40 text-[11px] font-bold text-rose-500 cursor-pointer ${pressCls}`.trim()}
                      >
                        {t.overrideMarkNsfw}
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {auditData.albumFolders.length > 0 && (
                <div className="space-y-1.5 max-h-48 overflow-y-auto custom-scrollbar pr-1">
                  {auditData.albumFolders.map((folder) => (
                    <div
                      key={`audit-af:${folder.name}`}
                      className={`rounded-xl bg-surface border border-border px-3 py-2 flex flex-wrap items-center justify-between gap-2 ${cardLiftCls}`.trim()}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xs font-semibold text-[var(--text-primary)] truncate">
                          {folder.name}
                        </span>
                        <span className="text-[11px] text-[var(--text-secondary)]">
                          ({folder.visibleCount})
                        </span>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onSetOverride('albumFolders', folder.name, 'nsfw')}
                        className={`px-2.5 py-1 rounded-lg bg-rose-500/15 border border-rose-500/40 text-[11px] font-bold text-rose-500 cursor-pointer ${pressCls}`.trim()}
                      >
                        {t.overrideMarkNsfw}
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="space-y-1.5">
                <div className="text-[11px] font-bold text-[var(--text-primary)]">
                  {t.auditUnratedHostsLabel}
                </div>
                {auditData.unratedHosts.length === 0 ? (
                  <p className="text-xs text-[var(--text-secondary)]">{t.auditNoUnratedHosts}</p>
                ) : (
                  <div className="space-y-1.5 max-h-48 overflow-y-auto custom-scrollbar pr-1">
                    {auditData.unratedHosts.map((item) => (
                      <div
                        key={`audit-host:${item.host}`}
                        className={`rounded-xl bg-surface border border-border px-3 py-2 flex flex-wrap items-center justify-between gap-2 ${cardLiftCls}`.trim()}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <Globe size={13} className="text-brand-400 shrink-0" aria-hidden="true" />
                          <span className="text-xs font-mono text-[var(--text-primary)] truncate">
                            {item.host}
                          </span>
                          <span className="text-[11px] text-[var(--text-secondary)]">
                            ({item.itemCount})
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => onSetOverride('domains', item.host, 'nsfw')}
                            className={`px-2.5 py-1 rounded-lg bg-rose-500/15 border border-rose-500/40 text-[11px] font-bold text-rose-500 cursor-pointer ${pressCls}`.trim()}
                          >
                            {t.overrideMarkNsfw}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => onSetOverride('domains', item.host, 'sfw')}
                            className={`px-2.5 py-1 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-[11px] font-bold text-emerald-500 cursor-pointer ${pressCls}`.trim()}
                          >
                            {t.overrideMarkSafe}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};

export const SafeModeSettingsSection: React.FC = () => {
  const settings = useAppStore((state) => state.settings);
  const addNotification = useAppStore((state) => state.addNotification);

  const enabled = useContentSafetyStore((state) => state.enabled);
  const pinEnabled = useContentSafetyStore((state) => state.pinEnabled);
  const startLockedOnBoot = useContentSafetyStore((state) => state.startLockedOnBoot);
  const policies = useContentSafetyStore((state) => state.policies);
  const osFileHidingSupported = useContentSafetyStore((state) => state.osFileHidingSupported);
  const overrides = useContentSafetyStore((state) => state.overrides);
  const learnedDomains = useContentSafetyStore((state) => state.learnedDomains);
  const toggleSafeMode = useContentSafetyStore((state) => state.toggleSafeMode);
  const updateConfig = useContentSafetyStore((state) => state.updateConfig);
  const loadOverrides = useContentSafetyStore((state) => state.loadOverrides);
  const setEntityOverride = useContentSafetyStore((state) => state.setEntityOverride);
  const deleteLearnedDomain = useContentSafetyStore((state) => state.deleteLearnedDomain);
  const openPinModal = useContentSafetyStore((state) => state.openPinModal);

  const [policiesOpen, setPoliciesOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<OverrideManagerTab>('folders');
  const [busy, setBusy] = useState(false);
  const [savedPulse, setSavedPulse] = useState(false);
  const [visualStatus, setVisualStatus] = useState<ContentSafetyVisualStatus | null>(null);
  const [visualBusy, setVisualBusy] = useState(false);
  const [auditData, setAuditData] = useState<ContentSafetyAuditVisiblePayload | null>(null);
  const [auditBusy, setAuditBusy] = useState(false);
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const lang: Language = settings?.language || 'pt-BR';
  const t = translations[lang]?.safeMode || translations['pt-BR'].safeMode;
  const noAnim = Boolean(settings?.disableAllAnimations);
  const soundEnabled = settings?.soundEnabled !== false;

  const loadVisualStatus = useCallback(async () => {
    try {
      const status = await backendApi.fetchContentSafetyVisualStatus();
      setVisualStatus(status);
    } catch {
      // Visual classifier status endpoint may be unavailable in static/preview builds.
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      void loadOverrides();
    } else {
      setAuditData(null);
    }
  }, [enabled, loadOverrides]);

  useEffect(() => {
    if (policiesOpen) {
      void loadVisualStatus();
    }
  }, [policiesOpen, loadVisualStatus]);

  useEffect(() => {
    if (!visualStatus?.downloading && !visualStatus?.scanning) return;
    const id = setInterval(() => {
      void loadVisualStatus();
    }, 1500);
    return () => clearInterval(id);
  }, [visualStatus?.downloading, visualStatus?.scanning, loadVisualStatus]);

  useEffect(() => {
    return () => {
      if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
    };
  }, []);

  const triggerSavedFeedback = (title: string, message: string) => {
    soundEffects.notifySuccess(soundEnabled);
    addNotification({ type: 'success', title, message });
    if (!noAnim) {
      setSavedPulse(true);
      if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
      pulseTimerRef.current = setTimeout(() => setSavedPulse(false), 600);
    }
  };

  const handleToggleSafeMode = async () => {
    if (busy) return;
    soundEffects.click(soundEnabled);
    if (enabled && pinEnabled) {
      openPinModal('unlock');
      return;
    }
    setBusy(true);
    try {
      const res = await toggleSafeMode(!enabled);
      if (res.ok) {
        triggerSavedFeedback(
          !enabled ? t.lockedToastTitle : t.unlockedToastTitle,
          !enabled ? t.lockedToastDesc : t.unlockedToastDesc
        );
      } else if (res.errorCode === 'SAFE_MODE_PIN_REQUIRED' || res.errorCode === 'SAFE_MODE_INVALID_PIN') {
        openPinModal('unlock');
      } else {
        soundEffects.notifyError(soundEnabled);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleToggleStartLocked = async (next: boolean) => {
    if (busy) return;
    soundEffects.click(soundEnabled);
    if (pinEnabled) {
      openPinModal('confirm_config', undefined, { startLockedOnBoot: next });
      return;
    }
    setBusy(true);
    try {
      const res = await updateConfig({ startLockedOnBoot: next });
      if (res.ok) {
        triggerSavedFeedback(t.sectionTitle, t.policiesSavedToast);
      } else {
        soundEffects.notifyError(soundEnabled);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleUpdatePolicy = async <K extends keyof ContentSafetyPolicies>(
    key: K,
    value: ContentSafetyPolicies[K]
  ) => {
    if (busy) return;
    soundEffects.click(soundEnabled);
    const patch = { policies: { [key]: value } };
    if (pinEnabled) {
      openPinModal('confirm_config', undefined, patch);
      return;
    }
    setBusy(true);
    try {
      const res = await updateConfig(patch);
      if (res.ok) {
        triggerSavedFeedback(t.advancedPoliciesTitle, t.policiesSavedToast);
      } else {
        soundEffects.notifyError(soundEnabled);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshAudit = async () => {
    if (busy || auditBusy || enabled) return;
    soundEffects.click(soundEnabled);
    setAuditBusy(true);
    try {
      const payload = await backendApi.fetchContentSafetyAuditVisible();
      setAuditData(payload);
    } catch (err) {
      soundEffects.notifyError(soundEnabled);
      addNotification({
        type: 'warning',
        title: t.auditTitle,
        message: err instanceof Error ? err.message : t.overrideLockedActionError,
      });
    } finally {
      setAuditBusy(false);
    }
  };

  const handleScanLibraryDomains = async () => {
    if (busy || auditBusy || enabled) return;
    soundEffects.click(soundEnabled);
    setAuditBusy(true);
    try {
      const res = await backendApi.scanContentSafetyLibraryDomains();
      await loadOverrides();
      const payload = await backendApi.fetchContentSafetyAuditVisible();
      setAuditData(payload);
      triggerSavedFeedback(
        t.auditTitle,
        `${res.newlyFlagged.length} (${res.scanned})`
      );
    } catch (err) {
      soundEffects.notifyError(soundEnabled);
      addNotification({
        type: 'warning',
        title: t.auditTitle,
        message: err instanceof Error ? err.message : t.overrideLockedActionError,
      });
    } finally {
      setAuditBusy(false);
    }
  };

  const handleDownloadVisualModel = async () => {
    if (busy || visualBusy) return;
    soundEffects.click(soundEnabled);
    setVisualBusy(true);
    try {
      const status = await backendApi.downloadContentSafetyVisualModel();
      setVisualStatus(status);
      triggerSavedFeedback(t.visualClassifierTitle, t.policiesSavedToast);
    } catch (err) {
      soundEffects.notifyError(soundEnabled);
      addNotification({
        type: 'warning',
        title: t.visualClassifierTitle,
        message: err instanceof Error ? err.message : t.overrideLockedActionError,
      });
      await loadVisualStatus();
    } finally {
      setVisualBusy(false);
    }
  };

  const handleScanVisual = async () => {
    if (busy || visualBusy || enabled) return;
    soundEffects.click(soundEnabled);
    setVisualBusy(true);
    try {
      const status = await backendApi.scanContentSafetyVisual();
      setVisualStatus(status);
      triggerSavedFeedback(t.visualClassifierTitle, t.visualScanningLabel);
    } catch (err) {
      soundEffects.notifyError(soundEnabled);
      addNotification({
        type: 'warning',
        title: t.visualClassifierTitle,
        message: err instanceof Error ? err.message : t.overrideLockedActionError,
      });
    } finally {
      setVisualBusy(false);
    }
  };

  const handleDeleteVisualModel = async () => {
    if (busy || visualBusy || enabled) return;
    soundEffects.click(soundEnabled);
    setVisualBusy(true);
    try {
      const status = await backendApi.deleteContentSafetyVisualModel();
      setVisualStatus(status);
      await updateConfig({ policies: { visualClassifierEnabled: false } });
      triggerSavedFeedback(t.visualClassifierTitle, t.policiesSavedToast);
    } catch (err) {
      soundEffects.notifyError(soundEnabled);
      addNotification({
        type: 'warning',
        title: t.visualClassifierTitle,
        message: err instanceof Error ? err.message : t.overrideLockedActionError,
      });
    } finally {
      setVisualBusy(false);
    }
  };

  const handleSetOverride = async (
    entityType: ContentSafetyEntityType,
    entityId: string,
    state: ContentSafetyOverrideValue
  ) => {
    if (busy) return;
    soundEffects.click(soundEnabled);
    setBusy(true);
    try {
      const res = await setEntityOverride(entityType, entityId, state);
      if (res.ok) {
        triggerSavedFeedback(t.overrideManagerTitle, t.overrideSavedToast);
        if (auditData && !enabled) {
          try {
            const refreshed = await backendApi.fetchContentSafetyAuditVisible();
            setAuditData(refreshed);
          } catch {
            // Best-effort refresh of visible audit list.
          }
        }
      } else {
        soundEffects.notifyError(soundEnabled);
        addNotification({
          type: 'warning',
          title: t.overrideManagerTitle,
          message: res.message || t.overrideLockedActionError,
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteLearnedDomain = async (domain: string) => {
    if (busy) return;
    soundEffects.click(soundEnabled);
    setBusy(true);
    try {
      const ok = await deleteLearnedDomain(domain);
      if (ok) {
        triggerSavedFeedback(t.overrideManagerTitle, t.overrideSavedToast);
      } else {
        soundEffects.notifyError(soundEnabled);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <SafeModeSettingsPanel
      enabled={enabled}
      pinEnabled={pinEnabled}
      startLockedOnBoot={startLockedOnBoot}
      policies={policies}
      osFileHidingSupported={osFileHidingSupported}
      overrides={overrides}
      learnedDomains={learnedDomains}
      lang={lang}
      disableAllAnimations={noAnim}
      viewTransitionAnimation={settings?.viewTransitionAnimation}
      animationSpeed={settings?.animationSpeed}
      busy={busy}
      savedPulse={savedPulse}
      policiesOpen={policiesOpen}
      activeTab={activeTab}
      visualStatus={visualStatus}
      visualBusy={visualBusy}
      auditData={auditData}
      auditBusy={auditBusy}
      onToggleSafeMode={handleToggleSafeMode}
      onToggleStartLocked={handleToggleStartLocked}
      onOpenPinAction={(purpose) => {
        soundEffects.click(soundEnabled);
        openPinModal(purpose);
      }}
      onUpdatePolicy={handleUpdatePolicy}
      onTogglePoliciesOpen={() => {
        soundEffects.click(soundEnabled);
        setPoliciesOpen((prev) => !prev);
      }}
      onSelectTab={(tab) => {
        soundEffects.click(soundEnabled);
        setActiveTab(tab);
      }}
      onSetOverride={handleSetOverride}
      onDeleteLearnedDomain={handleDeleteLearnedDomain}
      onDownloadVisualModel={handleDownloadVisualModel}
      onScanVisual={handleScanVisual}
      onDeleteVisualModel={handleDeleteVisualModel}
      onRefreshAudit={handleRefreshAudit}
      onScanLibraryDomains={handleScanLibraryDomains}
    />
  );
};
