/**
 * Device-scoped Music Hub preferences store (Phase 3 / U1–U6).
 * Persists strictly in localStorage under `imagex_music_preferences_v1` with
 * Safari Private-safe try/catch storage. Never stores tokens, blobs, history, or queue titles.
 */

import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';
import type { CustomEqPreset, MusicPreferencesState } from '../types/musicHub';
import type { QualityProfile } from '../types/musicLab';
import { detectDefaultMusicMarket, resolveEffectiveMusicMarket } from '../services/musicMarket';

export const MUSIC_PREFERENCES_STORAGE_KEY = 'imagex_music_preferences_v1';

export const CANONICAL_EQ_PRESETS: Readonly<Record<string, readonly [number, number, number, number, number]>> = {
  flat: [0, 0, 0, 0, 0],
  bass: [5, 3, 0, 0, 1],
  voice: [-2, -1, 4, 3, 1],
  acoustic: [2, 1, 1, 3, 2],
  electronic: [5, 2, -1, 2, 4],
  rock: [4, 2, -1, 3, 4],
  night: [3, 1, 0, -2, -3],
};

export const DEFAULT_MUSIC_PREFERENCES: MusicPreferencesState = {
  preferredQuality: 'source_original',
  wifiOnlyDownloads: false,
  explicitFilter: 'allow',
  autoplayEnabled: false,
  crossfadeSeconds: 0,
  gaplessEnabled: true,
  loudnessMode: 'off',
  monoAudio: false,
  balance: 0,
  eqEnabled: false,
  eqPresetId: 'flat',
  eqBands: [0, 0, 0, 0, 0],
  customEqPresets: [],
  musicPlaybackRate: 1,
  spokenSpeedByEntity: {},
  railMode: 'expanded',
  tracklistDensity: 'comfortable',
  libraryViewMode: 'list',
  openContextOnPlay: false,
  trackChangeToast: false,
  immersiveSpectrum: false,
  privateSessionUntil: null,
  offlineModeManual: false,
  deviceLabel: '',
  preferredSinkId: null,
  onboardingGenres: [],
  onboardingDismissed: false,
  autoSyncImportedPlaylists: true,
  autoDownloadSavedPlaylists: false,
  chartsMarket: detectDefaultMusicMarket(),
  chartsMarketMode: 'auto',
  subRegionId: null,
  subRegionMode: 'auto',
  localGeoHint: null,
  hideYoutubeSessionHintPermanently: false,
};

const safeLocalStorage: StateStorage = {
  getItem: (name: string): string | null => {
    try {
      return typeof localStorage !== 'undefined' ? localStorage.getItem(name) : null;
    } catch {
      return null;
    }
  },
  setItem: (name: string, value: string): void => {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(name, value);
      }
    } catch {
      // Safari Private / quota exceeded
    }
  },
  removeItem: (name: string): void => {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(name);
      }
    } catch {
      // Ignore
    }
  },
};

export interface MusicPreferencesStore extends MusicPreferencesState {
  setPreferredQuality: (quality: QualityProfile) => void;
  setWifiOnlyDownloads: (enabled: boolean) => void;
  setExplicitFilter: (mode: 'allow' | 'hide_strict') => void;
  setAutoplayEnabled: (enabled: boolean) => void;
  setCrossfadeSeconds: (seconds: number) => void;
  setGaplessEnabled: (enabled: boolean) => void;
  setLoudnessMode: (mode: 'off' | 'quiet' | 'normal' | 'loud') => void;
  setMonoAudio: (enabled: boolean) => void;
  setBalance: (balance: number) => void;
  setEqEnabled: (enabled: boolean) => void;
  selectEqPreset: (presetId: string) => void;
  setEqBand: (index: 0 | 1 | 2 | 3 | 4, gainDb: number) => void;
  resetEq: () => void;
  saveCustomEqPreset: (name: string) => CustomEqPreset | null;
  deleteCustomEqPreset: (presetId: string) => void;
  setMusicPlaybackRate: (rate: number) => void;
  setSpokenSpeed: (entityKey: string, rate: number) => void;
  setRailMode: (mode: 'expanded' | 'compact') => void;
  setTracklistDensity: (density: 'comfortable' | 'compact') => void;
  setLibraryViewMode: (mode: 'list' | 'grid') => void;
  setOpenContextOnPlay: (enabled: boolean) => void;
  setTrackChangeToast: (enabled: boolean) => void;
  setImmersiveSpectrum: (enabled: boolean) => void;
  togglePrivateSession: (hours?: number) => boolean;
  clearPrivateSession: () => void;
  isPrivateSessionActive: () => boolean;
  setOfflineModeManual: (enabled: boolean) => void;
  setDeviceLabel: (label: string) => void;
  setPreferredSinkId: (sinkId: string | null) => void;
  setOnboardingGenres: (genres: string[]) => void;
  dismissOnboarding: () => void;
  setAutoSyncImportedPlaylists: (enabled: boolean) => void;
  setAutoDownloadSavedPlaylists: (enabled: boolean) => void;
  setChartsMarket: (market: string) => void;
  setChartsMarketMode: (mode: 'auto' | 'manual') => void;
  setSubRegion: (value: string) => void;
  setLocalGeoHint: (hint: { market: string; subRegionId: string | null; detectedAt: number } | null) => void;
  dismissedYoutubeSessionHintSession: boolean;
  setHideYoutubeSessionHintPermanently: (hide: boolean) => void;
  dismissYoutubeSessionHintForSession: () => void;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

export function normalizeChartsMarket(raw: string): string {
  const cleaned = (raw || '').trim().toUpperCase();
  if (cleaned === 'AUTO') return detectDefaultMusicMarket();
  return /^[A-Z]{2}$/.test(cleaned) ? cleaned : detectDefaultMusicMarket();
}

export const useMusicPreferencesStore = create<MusicPreferencesStore>()(
  persist(
    (set, get) => ({
      ...DEFAULT_MUSIC_PREFERENCES,
      dismissedYoutubeSessionHintSession: false,

      setPreferredQuality: (preferredQuality) => set({ preferredQuality }),
      setWifiOnlyDownloads: (wifiOnlyDownloads) => set({ wifiOnlyDownloads }),
      setExplicitFilter: (explicitFilter) => set({ explicitFilter }),
      setAutoplayEnabled: (autoplayEnabled) => set({ autoplayEnabled }),
      setCrossfadeSeconds: (seconds) =>
        set({ crossfadeSeconds: Math.round(clamp(seconds, 0, 8) * 2) / 2 }),
      setGaplessEnabled: (gaplessEnabled) => set({ gaplessEnabled }),
      setLoudnessMode: (loudnessMode) => set({ loudnessMode }),
      setMonoAudio: (monoAudio) => set({ monoAudio }),
      setBalance: (balance) => set({ balance: Math.round(clamp(balance, -1, 1) * 20) / 20 }),
      setEqEnabled: (eqEnabled) => set({ eqEnabled }),

      selectEqPreset: (presetId) => {
        const canonical = CANONICAL_EQ_PRESETS[presetId];
        if (canonical) {
          set({
            eqPresetId: presetId,
            eqBands: [...canonical] as [number, number, number, number, number],
          });
          return;
        }
        const custom = get().customEqPresets.find((p) => p.id === presetId);
        if (custom) {
          set({
            eqPresetId: custom.id,
            eqBands: [...custom.bands] as [number, number, number, number, number],
          });
        }
      },

      setEqBand: (index, gainDb) => {
        const next = [...get().eqBands] as [number, number, number, number, number];
        next[index] = Math.round(clamp(gainDb, -12, 12));
        set({ eqBands: next, eqPresetId: 'custom' });
      },

      resetEq: () => set({ eqPresetId: 'flat', eqBands: [0, 0, 0, 0, 0] }),

      saveCustomEqPreset: (rawName) => {
        const name = (rawName || '').trim().slice(0, 40);
        if (!name) return null;
        const current = get().customEqPresets;
        if (current.length >= 10) return null;
        const preset: CustomEqPreset = {
          id: `custom_${Date.now().toString(36)}`,
          name,
          bands: [...get().eqBands] as [number, number, number, number, number],
        };
        set({ customEqPresets: [...current, preset], eqPresetId: preset.id });
        return preset;
      },

      deleteCustomEqPreset: (presetId) => {
        const next = get().customEqPresets.filter((p) => p.id !== presetId);
        set((s) => ({
          customEqPresets: next,
          eqPresetId: s.eqPresetId === presetId ? 'flat' : s.eqPresetId,
        }));
      },

      setMusicPlaybackRate: (rate) =>
        set({ musicPlaybackRate: Math.round(clamp(rate, 0.5, 2.0) * 20) / 20 }),

      setSpokenSpeed: (entityKey, rate) =>
        set((s) => ({
          spokenSpeedByEntity: {
            ...s.spokenSpeedByEntity,
            [entityKey]: Math.round(clamp(rate, 0.5, 2.5) * 20) / 20,
          },
        })),

      setRailMode: (railMode) => set({ railMode }),
      setTracklistDensity: (tracklistDensity) => set({ tracklistDensity }),
      setLibraryViewMode: (libraryViewMode) => set({ libraryViewMode }),
      setOpenContextOnPlay: (openContextOnPlay) => set({ openContextOnPlay }),
      setTrackChangeToast: (trackChangeToast) => set({ trackChangeToast }),
      setImmersiveSpectrum: (immersiveSpectrum) => set({ immersiveSpectrum }),

      togglePrivateSession: (hours = 6) => {
        const active = get().isPrivateSessionActive();
        if (active) {
          set({ privateSessionUntil: null });
          return false;
        }
        const until = Date.now() + Math.max(1, hours) * 60 * 60 * 1000;
        set({ privateSessionUntil: until });
        return true;
      },

      clearPrivateSession: () => set({ privateSessionUntil: null }),

      isPrivateSessionActive: () => {
        const until = get().privateSessionUntil;
        if (!until) return false;
        if (Date.now() >= until) {
          set({ privateSessionUntil: null });
          return false;
        }
        return true;
      },

      setOfflineModeManual: (offlineModeManual) => set({ offlineModeManual }),
      setDeviceLabel: (label) => set({ deviceLabel: (label || '').trim().slice(0, 60) }),
      setPreferredSinkId: (preferredSinkId) => set({ preferredSinkId }),
      setOnboardingGenres: (genres) => set({ onboardingGenres: genres.slice(0, 12) }),
      dismissOnboarding: () => set({ onboardingDismissed: true }),
      setAutoSyncImportedPlaylists: (autoSyncImportedPlaylists) => set({ autoSyncImportedPlaylists }),
      setAutoDownloadSavedPlaylists: (autoDownloadSavedPlaylists) => set({ autoDownloadSavedPlaylists }),
      setChartsMarket: (market) => {
        const cleaned = (market || '').trim().toUpperCase();
        if (cleaned === 'AUTO') {
          const hint = get().localGeoHint;
          set({
            chartsMarketMode: 'auto',
            chartsMarket: detectDefaultMusicMarket({ localGeoHint: hint }),
            subRegionMode: 'auto',
            subRegionId: null,
          });
          return;
        }
        const nextMarket = normalizeChartsMarket(cleaned);
        const prevMarket = get().chartsMarket;
        set({
          chartsMarketMode: 'manual',
          chartsMarket: nextMarket,
          ...(nextMarket !== prevMarket ? { subRegionMode: 'auto' as const, subRegionId: null } : {}),
        });
      },
      setChartsMarketMode: (mode) =>
        set((s) => ({
          chartsMarketMode: mode,
          chartsMarket:
            mode === 'auto'
              ? detectDefaultMusicMarket({ localGeoHint: s.localGeoHint })
              : normalizeChartsMarket(s.chartsMarket),
        })),
      setSubRegion: (value) => {
        const cleaned = (value || '').trim().toUpperCase();
        if (cleaned === 'AUTO') {
          set({ subRegionMode: 'auto', subRegionId: null });
          return;
        }
        if (cleaned === 'OFF') {
          set({ subRegionMode: 'off', subRegionId: null });
          return;
        }
        set({ subRegionMode: 'manual', subRegionId: cleaned });
      },
      setLocalGeoHint: (hint) => {
        if (!hint) {
          set((s) => ({
            localGeoHint: null,
            ...(s.chartsMarketMode === 'auto' ? { chartsMarket: detectDefaultMusicMarket() } : {}),
          }));
          return;
        }
        const safeMarket = (hint.market || '').trim().toUpperCase();
        if (!/^[A-Z]{2}$/.test(safeMarket)) return;
        const safeHint = {
          market: safeMarket,
          subRegionId: hint.subRegionId ? hint.subRegionId.trim().toUpperCase() : null,
          detectedAt: typeof hint.detectedAt === 'number' && Number.isFinite(hint.detectedAt) ? hint.detectedAt : Date.now(),
        };
        set((s) => ({
          localGeoHint: safeHint,
          ...(s.chartsMarketMode === 'auto'
            ? { chartsMarket: detectDefaultMusicMarket({ localGeoHint: safeHint }) }
            : {}),
        }));
      },
      setHideYoutubeSessionHintPermanently: (hide) =>
        set({ hideYoutubeSessionHintPermanently: Boolean(hide) }),
      dismissYoutubeSessionHintForSession: () =>
        set({ dismissedYoutubeSessionHintSession: true }),
    }),
    {
      name: MUSIC_PREFERENCES_STORAGE_KEY,
      storage: createJSONStorage(() => safeLocalStorage),
      version: 3,
      migrate: (persistedState: unknown, version: number) => {
        const state = (persistedState && typeof persistedState === 'object'
          ? { ...(persistedState as Record<string, unknown>) }
          : {}) as Partial<MusicPreferencesState>;
        if (version < 2) {
          const prevMarket = typeof state.chartsMarket === 'string' ? state.chartsMarket.trim().toUpperCase() : '';
          // v1 defaulted everyone to 'BR'; keep non-BR manual picks, auto-detect for 'BR'/missing
          if (prevMarket && prevMarket !== 'BR' && /^[A-Z]{2}$/.test(prevMarket)) {
            state.chartsMarketMode = 'manual';
            state.chartsMarket = prevMarket;
          } else {
            state.chartsMarketMode = 'auto';
            state.chartsMarket = detectDefaultMusicMarket();
          }
        }
        if (version < 3) {
          state.subRegionId = null;
          state.subRegionMode = 'auto';
          state.localGeoHint = null;
        }
        return state as MusicPreferencesState;
      },
      partialize: (state): MusicPreferencesState => ({
        preferredQuality: state.preferredQuality,
        wifiOnlyDownloads: state.wifiOnlyDownloads,
        explicitFilter: state.explicitFilter,
        autoplayEnabled: state.autoplayEnabled,
        crossfadeSeconds: state.crossfadeSeconds,
        gaplessEnabled: state.gaplessEnabled,
        loudnessMode: state.loudnessMode,
        monoAudio: state.monoAudio,
        balance: state.balance,
        eqEnabled: state.eqEnabled,
        eqPresetId: state.eqPresetId,
        eqBands: state.eqBands,
        customEqPresets: state.customEqPresets,
        musicPlaybackRate: state.musicPlaybackRate,
        spokenSpeedByEntity: state.spokenSpeedByEntity,
        railMode: state.railMode,
        tracklistDensity: state.tracklistDensity,
        libraryViewMode: state.libraryViewMode,
        openContextOnPlay: state.openContextOnPlay,
        trackChangeToast: state.trackChangeToast,
        immersiveSpectrum: state.immersiveSpectrum,
        privateSessionUntil: state.privateSessionUntil,
        offlineModeManual: state.offlineModeManual,
        deviceLabel: state.deviceLabel,
        preferredSinkId: state.preferredSinkId,
        onboardingGenres: state.onboardingGenres,
        onboardingDismissed: state.onboardingDismissed,
        autoSyncImportedPlaylists: state.autoSyncImportedPlaylists,
        autoDownloadSavedPlaylists: state.autoDownloadSavedPlaylists,
        chartsMarket: resolveEffectiveMusicMarket(state.chartsMarketMode, state.chartsMarket, {
          localGeoHint: state.localGeoHint ?? null,
        }),
        chartsMarketMode: state.chartsMarketMode === 'manual' ? 'manual' : 'auto',
        subRegionId: state.subRegionId ?? null,
        subRegionMode: state.subRegionMode === 'manual' || state.subRegionMode === 'off' ? state.subRegionMode : 'auto',
        localGeoHint: state.localGeoHint ?? null,
        hideYoutubeSessionHintPermanently: Boolean(state.hideYoutubeSessionHintPermanently),
      }),
    },
  ),
);
