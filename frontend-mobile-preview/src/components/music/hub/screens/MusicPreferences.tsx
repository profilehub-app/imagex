import { TailscaleRemoteAccessCard } from '../../../settings/TailscaleRemoteAccessCard';
import { YouTubeSessionSettingsCard } from '../../../settings/YouTubeSessionSettingsCard';
/**
 * Complete Music Preferences Screen (`screen=preferences` — Phase 9 / U5 — Plan 3 §5.8).
 *
 * Desktop layout: 200px sticky section index + 720px content column inside shell.
 * Sections:
 * 1. Playback & Audio (Crossfade 0-8s, Gapless, Autoplay, Loudness Normalization, Mono, L/R Balance, Rate)
 * 2. Equalizer (INLINE `<MusicEqualizer inline />` with 5 bands + SVG curve + 7 presets)
 * 3. Library & Local Sources ("Show music from..." connected to `/api/music/local-folders` + Import Library)
 * 4. Display (Open Context on play, Track change toast, Immersive spectrum, List density)
 * 5. Downloads & Storage (Quality profile, Wi-Fi only, `<MusicStorageBar />`)
 * 6. Discovery/Explicit, Notifications (`<MusicNotificationSettings />`) & Shortcuts (`?`)
 */

import { MusicActionButton } from '../parts/MusicActionButton';
import { MusicToggleSwitch } from '../parts/MusicToggleSwitch';
import React, { useEffect, useState } from 'react';
import {
  Bell,
  FolderPlus,
  HardDrive,
  Keyboard,
  KeyRound,
  Link2,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Volume2,
} from 'lucide-react';
import type { LocalMusicFolder, MusicRouteState } from '../../../../types/musicHub';
import type { QualityProfile } from '../../../../types/musicLab';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicPreferencesStore } from '../../../../store/useMusicPreferencesStore';
import { translations } from '../../../../i18n/translations';
import {
  addLocalFolderApi,
  deleteLocalFolderApi,
  getDesktopMusicLanAccess,
  getDesktopMusicPairingCode,
  listLocalFoldersApi,
  scanLocalFolderApi,
  setDesktopMusicLanAccess,
  updateLocalFolderApi,
} from '../../../../services/musicApi';
import { shouldHideKeyboardShortcuts, useClientPlatform } from '../../../../services/clientPlatform';
import { PcServerAdvancedSection } from '../../../common/PcServerAdvancedSection';
import { detectDefaultMusicMarket } from '../../../../services/musicMarket';
import {
  listSubRegionsForMarket,
  requestLocalDeviceRegionHint,
} from '../../../../services/musicRegionProfile';
import { useMusicRegionProfile } from '../../../../hooks/useMusicRegionProfile';
import { MusicEqualizer } from '../../player/MusicEqualizer';
import { MusicStorageBar } from '../parts/MusicStorageBar';
import { MusicNotificationSettings } from '../parts/MusicNotificationSettings';
import { MusicChartsRegionSelect } from '../parts/MusicTrendingChartsControls';

export interface MusicPreferencesProps {
  onNavigate: (next: MusicRouteState) => void;
  onOpenShortcuts: () => void;
}

export const MusicPreferences: React.FC<MusicPreferencesProps> = ({
  onNavigate,
  onOpenShortcuts,
}) => {
  const platform = useClientPlatform();
  const hideKeyboardShortcuts = shouldHideKeyboardShortcuts(platform);
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const pr = t.preferences;

  const prefs = useMusicPreferencesStore();
  const regionProfile = useMusicRegionProfile(language, t.discovery.trending.markets);
  const subRegions = listSubRegionsForMarket(regionProfile.market);
  const detectedMarket = detectDefaultMusicMarket({
    appLocale: language,
    localGeoHint: prefs.localGeoHint,
  });

  const [geoBusy, setGeoBusy] = useState(false);
  const [geoMessage, setGeoMessage] = useState<string | null>(null);

  const [folders, setFolders] = useState<LocalMusicFolder[]>([]);
  const [newFolderPath, setNewFolderPath] = useState('');
  const [folderBusy, setFolderBusy] = useState(false);
  const [scanningFolderId, setScanningFolderId] = useState<string | null>(null);
  const [folderMsg, setFolderMsg] = useState<string | null>(null);
  const [pairingCode, setPairingCode] = useState('');
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingFailed, setPairingFailed] = useState(false);
  const [requiresPairing, setRequiresPairing] = useState<boolean | null>(null);
  const [savingLanAccess, setSavingLanAccess] = useState(false);
  const [lanAccessFailed, setLanAccessFailed] = useState(false);

  useEffect(() => {
    void listLocalFoldersApi()
      .then((res) => setFolders(res.folders || []))
      .catch(() => undefined);
    void getDesktopMusicLanAccess()
      .then((res) => setRequiresPairing(res.requires_pairing))
      .catch(() => undefined);
  }, []);

  const updateLanAccess = async (next: boolean) => {
    setSavingLanAccess(true);
    setLanAccessFailed(false);
    try {
      const { requires_pairing } = await setDesktopMusicLanAccess(next);
      setRequiresPairing(requires_pairing);
      setPairingCode('');
      setPairingFailed(false);
    } catch {
      setLanAccessFailed(true);
    } finally {
      setSavingLanAccess(false);
    }
  };

  const showPairingCode = async () => {
    if (pairingCode) {
      setPairingCode('');
      return;
    }
    setPairingBusy(true);
    setPairingFailed(false);
    try {
      const { token } = await getDesktopMusicPairingCode();
      setPairingCode(token);
    } catch {
      setPairingFailed(true);
    } finally {
      setPairingBusy(false);
    }
  };

  const handleAddFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newFolderPath.trim();
    if (!cleaned || folderBusy) return;
    setFolderBusy(true);
    setFolderMsg(null);
    try {
      const added = await addLocalFolderApi(cleaned);
      setFolders((prev) => [...prev.filter((f) => f.folder_id !== added.folder_id), added]);
      setNewFolderPath('');
    } catch {
      setFolderMsg(pr.folderError);
    } finally {
      setFolderBusy(false);
    }
  };

  const handleToggleFolder = async (folder: LocalMusicFolder) => {
    try {
      const updated = await updateLocalFolderApi(folder.folder_id, !folder.enabled);
      setFolders((prev) => prev.map((f) => (f.folder_id === updated.folder_id ? updated : f)));
    } catch {
      // Ignore
    }
  };

  const handleScanFolder = async (folder: LocalMusicFolder) => {
    setFolderBusy(true);
    setScanningFolderId(folder.folder_id);
    try {
      const res = await scanLocalFolderApi(folder.folder_id);
      setFolders((prev) => prev.map((f) => (f.folder_id === res.folder.folder_id ? res.folder : f)));
      setFolderMsg(pr.folderScannedMsg.replace('{count}', String(res.imported)));
    } catch {
      setFolderMsg(pr.folderError);
    } finally {
      setFolderBusy(false);
      setScanningFolderId(null);
    }
  };

  const handleDeleteFolder = async (folderId: string) => {
    try {
      await deleteLocalFolderApi(folderId);
      setFolders((prev) => prev.filter((f) => f.folder_id !== folderId));
    } catch {
      // Ignore
    }
  };

  const handleRefineRegionLocally = async () => {
    if (geoBusy) return;
    setGeoBusy(true);
    setGeoMessage(null);
    try {
      const result = await requestLocalDeviceRegionHint();
      if (result.ok) {
        prefs.setLocalGeoHint(result.hint);
        if (prefs.chartsMarketMode === 'manual' && prefs.chartsMarket !== result.hint.market) {
          prefs.setChartsMarket('AUTO');
        }
        if (prefs.subRegionMode !== 'auto') {
          prefs.setSubRegion('AUTO');
        }
      } else if (result.reason === 'unsupported') {
        setGeoMessage(pr.regionRefineUnsupported);
      } else if (result.reason === 'permission_denied') {
        setGeoMessage(pr.regionRefineDenied);
      } else {
        setGeoMessage(pr.regionRefineFailed);
      }
    } finally {
      setGeoBusy(false);
    }
  };

  const regionSourceLabelMap = {
    manual: pr.regionSourceManual,
    local_geo: pr.regionSourceLocalGeo,
    timezone: pr.regionSourceTimezone,
    language: pr.regionSourceLanguage,
    app_locale: pr.regionSourceAppLocale,
    global_fallback: pr.regionSourceGlobal,
  } as const;

  const sections = [
    ['pref-audio', pr.navAudio, Volume2],
    ['pref-youtube-session', pr.navYouTubeSession, KeyRound],
    ['pref-eq', pr.navEq, SlidersHorizontal],
    ['pref-library', pr.navLibrary, FolderPlus],
    ['pref-display', pr.navDisplay, Sparkles],
    ['pref-storage', pr.navStorage, HardDrive],
    ['pref-notif', pr.navNotifications, Bell],
  ] as const;

  return (
    <div className="flex flex-col lg:flex-row gap-6 pb-10">
      {/* Desktop Sticky 200px Index */}
      <nav aria-label={t.screens.preferencesTitle} className="hidden lg:block w-[200px] shrink-0">
        <div className="sticky top-4 space-y-1">
          <h1 className="text-lg font-extrabold text-[var(--tl-text-primary,#f1f5f9)] px-3 pb-2">
            {t.screens.preferencesTitle}
          </h1>
          {sections.map(([id, label, Icon]) => (
            <a
              key={id}
              href={`#${id}`}
              onClick={(e) => {
                e.preventDefault();
                document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' });
              }}
              className="flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-semibold text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
            >
              <Icon size={14} />
              <span>{label}</span>
            </a>
          ))}
        </div>
      </nav>

      {/* Main 720px Column */}
      <div className="flex-1 max-w-[720px] space-y-6">
        <h1 className="lg:hidden text-2xl font-extrabold text-[var(--tl-text-primary,#f1f5f9)]">
          {t.screens.preferencesTitle}
        </h1>

        {/* 1. Playback & Audio */}
        <section
          id="pref-audio"
          className="rounded-2xl p-4 sm:p-5 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.16))] space-y-4"
        >
          <h2 className="text-base font-bold text-[var(--tl-text-primary,#f1f5f9)]">{pr.navAudio}</h2>

          {/* Crossfade 0-8s */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-sm">
              <span className="font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{pr.crossfadeLabel}</span>
              <span className="font-mono text-xs text-[var(--music-accent-strong)]">
                {prefs.crossfadeSeconds > 0 ? `${prefs.crossfadeSeconds}s` : pr.off}
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={8}
              step={0.5}
              value={prefs.crossfadeSeconds}
              onChange={(e) => prefs.setCrossfadeSeconds(Number(e.target.value))}
              className="w-full accent-[var(--tl-accent,#38bdf8)]"
            />
          </div>

          <label className="flex items-center justify-between gap-3 cursor-pointer">
            <span className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{pr.gaplessLabel}</span>
            <MusicToggleSwitch
              checked={prefs.gaplessEnabled}
              onChange={(checked) => prefs.setGaplessEnabled(checked)}
            />
          </label>

          <label className="flex items-center justify-between gap-3 cursor-pointer">
            <span className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{pr.autoplayLabel}</span>
            <MusicToggleSwitch
              checked={prefs.autoplayEnabled}
              onChange={(checked) => prefs.setAutoplayEnabled(checked)}
            />
          </label>

          {/* Loudness Normalization */}
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{pr.loudnessLabel}</span>
            <select
              value={prefs.loudnessMode}
              onChange={(e) => prefs.setLoudnessMode(e.target.value as 'off' | 'quiet' | 'normal' | 'loud')}
              className="h-9 px-3 rounded-xl text-xs font-semibold bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-primary,#f1f5f9)]"
            >
              <option value="off">{pr.off}</option>
              <option value="quiet">{pr.loudnessQuiet}</option>
              <option value="normal">{pr.loudnessNormal}</option>
              <option value="loud">{pr.loudnessLoud}</option>
            </select>
          </div>

          {/* Mono & Balance */}
          <label className="flex items-center justify-between gap-3 cursor-pointer">
            <span className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{pr.monoLabel}</span>
            <MusicToggleSwitch
              checked={prefs.monoAudio}
              onChange={(checked) => prefs.setMonoAudio(checked)}
            />
          </label>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-sm">
              <span className="font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{pr.balanceLabel}</span>
              <span className="font-mono text-xs text-[var(--tl-text-secondary,#94a3b8)]">
                {prefs.balance === 0 ? '0%' : prefs.balance < 0 ? `L ${Math.round(Math.abs(prefs.balance) * 100)}%` : `R ${Math.round(prefs.balance * 100)}%`}
              </span>
            </div>
            <input
              type="range"
              min={-1}
              max={1}
              step={0.05}
              value={prefs.balance}
              onChange={(e) => {
                const v = Number(e.target.value);
                prefs.setBalance(Math.abs(v) < 0.06 ? 0 : v);
              }}
              className="w-full accent-[var(--tl-accent,#38bdf8)]"
            />
          </div>
        </section>

        {/* 1b. Optional Local YouTube Session (Music Hub — Strict Opt-In Desktop Host) */}
        <YouTubeSessionSettingsCard />

        {/* 2. Equalizer INLINE (Plan 3 §5.8) */}
        <section id="pref-eq" className="space-y-2.5">
          <h2 className="text-base font-bold text-[var(--tl-text-primary,#f1f5f9)]">{pr.navEq}</h2>
          <MusicEqualizer inline />
        </section>

        {/* 3. Library & Local Sources ("Show music from...") */}
        <section
          id="pref-library"
          className="rounded-2xl p-4 sm:p-5 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.16))] space-y-4"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-bold text-[var(--tl-text-primary,#f1f5f9)]">{pr.showMusicFromTitle}</h2>
            <button
              type="button"
              onClick={() => onNavigate({ screen: 'imports' })}
              className="min-h-[36px] px-3.5 rounded-full text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] inline-flex items-center gap-1.5"
            >
              <Link2 size={13} />
              {pr.importLibraryBtn}
            </button>
          </div>

          <label className="flex items-center justify-between gap-3 cursor-pointer">
            <span className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{pr.compactRailLabel}</span>
            <MusicToggleSwitch
              checked={prefs.railMode === 'compact'}
              onChange={(checked) => prefs.setRailMode(checked ? 'compact' : 'expanded')}
            />
          </label>

          {/* Auto-sync imported public playlists (SWR + 15m cooldown + concurrency=1) */}
          <label className="flex items-start justify-between gap-3 cursor-pointer pt-1">
            <div>
              <span className="block text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">
                {language === 'pt-BR'
                  ? 'Sincronizar playlists importadas automaticamente'
                  : 'Auto-sync imported playlists'}
              </span>
              <span className="block text-xs text-[var(--tl-text-secondary,#94a3b8)]">
                {language === 'pt-BR'
                  ? 'Verifica novidades no Spotify e YouTube Music em segundo plano ao abrir a playlist (intervalo mínimo de 15 min).'
                  : 'Checks public Spotify and YouTube Music links in the background when opened (15-minute cooldown).'}
              </span>
            </div>
            <MusicToggleSwitch
              checked={prefs.autoSyncImportedPlaylists !== false}
              onChange={(checked) => prefs.setAutoSyncImportedPlaylists(checked)}
            />
          </label>

          {/* Auto-download saved playlists / albums */}
          <label className="flex items-start justify-between gap-3 cursor-pointer pt-1">
            <div>
              <span className="block text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">
                {language === 'pt-BR'
                  ? 'Downloads automáticos de playlists salvas'
                  : 'Auto-download saved playlists'}
              </span>
              <span className="block text-xs text-[var(--tl-text-secondary,#94a3b8)]">
                {language === 'pt-BR'
                  ? 'Baixa automaticamente faixas novas de playlists e álbuns salvos quando houver conexão.'
                  : 'Automatically downloads new tracks in saved playlists and albums when online.'}
              </span>
            </div>
            <MusicToggleSwitch
              checked={prefs.autoDownloadSavedPlaylists === true}
              onChange={(checked) => prefs.setAutoDownloadSavedPlaylists(checked)}
            />
          </label>

          {/* Local Folders list connected to /api/music/local-folders */}
          <PcServerAdvancedSection testId="music-pc-local-folders-advanced">
          <form onSubmit={(e) => void handleAddFolder(e)} className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              value={newFolderPath}
              onChange={(e) => setNewFolderPath(e.target.value)}
              placeholder={pr.addFolderPlaceholder}
              className="flex-1 min-h-[40px] px-3 rounded-xl text-sm bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] text-[var(--tl-text-primary,#f1f5f9)]"
            />
            <button
              type="submit"
              disabled={folderBusy || !newFolderPath.trim()}
              className="min-h-[40px] px-4 rounded-xl text-xs font-bold border border-[var(--tl-border-strong,rgba(148,163,184,0.26))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] inline-flex items-center justify-center gap-1.5 disabled:opacity-40"
            >
              <FolderPlus size={14} />
              {pr.addFolderBtn}
            </button>
          </form>

          {folderMsg && <p className="text-xs text-[var(--music-accent-strong)]">{folderMsg}</p>}

          {folders.length > 0 && (
            <div className="space-y-2">
              {folders.map((folder) => (
                <div
                  key={folder.folder_id}
                  className="p-2.5 rounded-xl bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border,rgba(148,163,184,0.14))] flex items-center gap-2.5"
                >
                  <MusicToggleSwitch
                    ariaLabel={folder.path}
                    checked={folder.enabled}
                    onChange={() => void handleToggleFolder(folder)}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-mono text-[var(--tl-text-primary,#f1f5f9)] truncate">
                      {folder.path}
                    </p>
                    <p className="text-[11px] font-mono text-[var(--tl-text-secondary,#94a3b8)]">
                      {t.rail.tracksCount.replace('{count}', String(folder.track_count))}
                    </p>
                  </div>
                  <MusicActionButton
                    disabled={folderBusy}
                    busy={scanningFolderId === folder.folder_id}
                    onClick={() => void handleScanFolder(folder)}
                    aria-label={pr.scanFolderBtn}
                    title={pr.scanFolderBtn}
                    icon={<RefreshCw size={14} />}
                    iconSize={14}
                    className="w-8 h-8 disabled:opacity-45"
                  />
                  <button
                    type="button"
                    onClick={() => void handleDeleteFolder(folder.folder_id)}
                    aria-label={t.library.removeSelected}
                    className="w-8 h-8 rounded-lg flex items-center justify-center text-rose-400 hover:bg-rose-500/10"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}
          </PcServerAdvancedSection>
        </section>

        {/* 4. Display & Explicit Content */}
        <section
          id="pref-display"
          className="rounded-2xl p-4 sm:p-5 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.16))] space-y-3.5"
        >
          <h2 className="text-base font-bold text-[var(--tl-text-primary,#f1f5f9)]">{pr.navDisplay}</h2>

          <label className="flex items-center justify-between gap-3 cursor-pointer">
            <span className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{pr.openContextOnPlay}</span>
            <MusicToggleSwitch
              checked={prefs.openContextOnPlay}
              onChange={(checked) => prefs.setOpenContextOnPlay(checked)}
            />
          </label>

          <label className="flex items-center justify-between gap-3 cursor-pointer">
            <span className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{pr.trackChangeToast}</span>
            <MusicToggleSwitch
              checked={prefs.trackChangeToast}
              onChange={(checked) => prefs.setTrackChangeToast(checked)}
            />
          </label>

          <label className="flex items-center justify-between gap-3 cursor-pointer">
            <span className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{pr.immersiveSpectrum}</span>
            <MusicToggleSwitch
              checked={prefs.immersiveSpectrum}
              onChange={(checked) => prefs.setImmersiveSpectrum(checked)}
            />
          </label>

          <div className="flex items-center justify-between gap-3">
            <span className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{pr.explicitFilterLabel}</span>
            <select
              value={prefs.explicitFilter}
              onChange={(e) => prefs.setExplicitFilter(e.target.value as 'allow' | 'hide_strict')}
              className="h-9 px-3 rounded-xl text-xs font-semibold bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-primary,#f1f5f9)]"
            >
              <option value="allow">{pr.explicitAllow}</option>
              <option value="hide_strict">{pr.explicitHide}</option>
            </select>
          </div>

          <div className="space-y-3 pt-1 border-t border-[var(--tl-border,rgba(148,163,184,0.14))]">
            <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
              <div className="min-w-0">
                <span className="block text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">
                  {t.discovery.trending.regionLabel}
                </span>
                <span className="block text-xs text-[var(--tl-text-secondary,#94a3b8)]">
                  {pr.regionSourceLabel.replace('{source}', regionSourceLabelMap[regionProfile.marketSource])}
                </span>
              </div>
              <MusicChartsRegionSelect
                market={regionProfile.market}
                marketMode={prefs.chartsMarketMode}
                detectedMarket={detectedMarket}
                locale={language}
                onChange={prefs.setChartsMarket}
                strings={t.discovery.trending}
              />
            </div>

            {subRegions.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">
                  {pr.subRegionLabel}
                </span>
                <select
                  aria-label={pr.subRegionLabel}
                  value={
                    prefs.subRegionMode === 'off'
                      ? 'OFF'
                      : prefs.subRegionMode === 'manual' && prefs.subRegionId
                        ? prefs.subRegionId
                        : 'AUTO'
                  }
                  onChange={(e) => prefs.setSubRegion(e.target.value)}
                  className="h-9 px-3 rounded-xl text-xs font-semibold bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-primary,#f1f5f9)]"
                >
                  <option value="AUTO">
                    {regionProfile.subRegionLabel && regionProfile.subRegionSource !== 'manual'
                      ? pr.subRegionAuto.replace('{region}', regionProfile.subRegionLabel)
                      : pr.subRegionAutoNone}
                  </option>
                  <option value="OFF">{pr.subRegionOff}</option>
                  {subRegions.map((sub) => (
                    <option key={sub.id} value={sub.id}>
                      {language === 'pt-BR' ? sub.labelPt : sub.labelEn}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {regionProfile.subRegionSource === 'timezone' && regionProfile.subRegionConfidence === 'low' && (
              <p className="text-xs text-amber-300/90">{pr.regionConfidenceLow}</p>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={geoBusy}
                onClick={() => void handleRefineRegionLocally()}
                className="music-tier1 h-9 px-3.5 rounded-full text-xs font-semibold inline-flex items-center justify-center leading-tight border border-[var(--tl-border-strong,rgba(148,163,184,0.26))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] disabled:opacity-50"
              >
                {geoBusy ? pr.regionRefineBusy : pr.regionRefineBtn}
              </button>
              {prefs.localGeoHint && (
                <button
                  type="button"
                  onClick={() => {
                    prefs.setLocalGeoHint(null);
                    setGeoMessage(null);
                  }}
                  className="music-tier1 h-9 px-3.5 rounded-full text-xs font-semibold inline-flex items-center justify-center leading-tight border border-transparent text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
                >
                  {pr.regionRefineClear}
                </button>
              )}
            </div>

            {geoMessage && (
              <p role="status" className="text-xs text-[var(--music-accent-strong)]">{geoMessage}</p>
            )}
            <p className="text-[11px] leading-relaxed text-[var(--tl-text-secondary,#94a3b8)]">
              {pr.regionRefineHelp}
            </p>
          </div>
        </section>

        {/* 5. Downloads & Storage */}
        <section id="pref-storage" className="space-y-3">
          <div className="rounded-2xl p-4 sm:p-5 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.16))] space-y-3.5">
            <h2 className="text-base font-bold text-[var(--tl-text-primary,#f1f5f9)]">{pr.navStorage}</h2>

            <div className="flex items-center justify-between gap-3">
              <span className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{pr.defaultQualityLabel}</span>
              <select
                value={prefs.preferredQuality}
                onChange={(e) => prefs.setPreferredQuality(e.target.value as QualityProfile)}
                className="h-9 px-3 rounded-xl text-xs font-semibold bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-primary,#f1f5f9)]"
              >
                <option value="source_original">Source Original</option>
                <option value="aac_256">AAC 256 kbps</option>
                <option value="mp3_320">MP3 320 kbps</option>
              </select>
            </div>

            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{pr.wifiOnlyLabel}</span>
              <MusicToggleSwitch
                checked={prefs.wifiOnlyDownloads}
                onChange={(checked) => prefs.setWifiOnlyDownloads(checked)}
              />
            </label>
          </div>

          <MusicStorageBar />
        </section>

        {/* 6. Notifications & Shortcuts */}
        <section id="pref-notif" className="space-y-3">
          <MusicNotificationSettings />

          <div className="rounded-2xl p-4 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.16))] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)]">{t.connect.title}</span>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new CustomEvent('imagex:music-toggle-devices'))}
                  className="inline-flex min-h-[44px] items-center justify-center rounded-full border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] px-4 text-xs font-bold leading-tight"
                >
                  {t.connect.manageDevices}
                </button>
                {requiresPairing && (
                  <button
                    type="button"
                    disabled={pairingBusy || savingLanAccess}
                    aria-expanded={Boolean(pairingCode)}
                    onClick={() => void showPairingCode()}
                    className="inline-flex min-h-[44px] items-center justify-center rounded-full border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] px-4 text-xs font-bold leading-tight disabled:opacity-50"
                  >
                    {pairingCode ? t.connect.hidePairingCode : t.connect.showPairingCode}
                  </button>
                )}
              </div>
            </div>
            {requiresPairing !== null && (
              <div className="flex min-h-[44px] items-center justify-between gap-4 border-t border-[var(--tl-border,rgba(148,163,184,0.16))] pt-3">
                <div>
                  <p className="text-sm font-semibold">{t.connect.requireWifiPairing}</p>
                  <p className="text-sm text-[var(--tl-text-secondary,#94a3b8)]">{t.connect.requireWifiPairingHelp}</p>
                </div>
                <MusicToggleSwitch
                  checked={requiresPairing}
                  onChange={(next) => void updateLanAccess(next)}
                  disabled={savingLanAccess || pairingBusy}
                  ariaLabel={t.connect.requireWifiPairing}
                />
              </div>
            )}
            {lanAccessFailed && <p role="alert" className="text-sm text-rose-400">{t.connect.lanAccessSaveError}</p>}
            {pairingCode && (
              <label className="block space-y-2 text-sm text-[var(--tl-text-secondary,#94a3b8)]">
                <span>{t.connect.pairingCodeHelp}</span>
                <input readOnly value={pairingCode} onFocus={(event) => event.currentTarget.select()}
                  className="block h-11 w-full rounded-xl border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] bg-[var(--tl-bg,#0b0f19)] px-3 font-mono text-base text-[var(--tl-text-primary,#f1f5f9)]" />
              </label>
            )}
            {pairingFailed && <p role="status" className="text-sm text-rose-400">{t.connect.pairingCodeUnavailable}</p>}
          </div>

          <PcServerAdvancedSection testId="music-pc-tailscale-advanced">
            <TailscaleRemoteAccessCard variant="music" />
          </PcServerAdvancedSection>

          {!hideKeyboardShortcuts && (
            <div className="rounded-2xl p-4 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.16))] flex items-center justify-between gap-3">
              <span className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-2">
                <Keyboard size={16} className="text-[var(--music-accent-strong)]" />
                {t.shortcuts.title}
              </span>
              <button
                type="button"
                onClick={onOpenShortcuts}
                className="min-h-[38px] px-4 rounded-full text-xs font-bold border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)]"
              >
                {pr.viewShortcutsBtn} (?)
              </button>
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
