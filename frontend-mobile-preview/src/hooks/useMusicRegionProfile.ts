/**
 * Reactive Music Hub region & sub-region profile hook + non-React market getter.
 * Centralizes market resolution across every catalog screen and background service
 * so no caller hardcodes `language === 'pt-BR' ? 'BR' : 'US'`.
 */

import { useMemo } from 'react';
import { useMusicPreferencesStore } from '../store/useMusicPreferencesStore';
import { resolveEffectiveMusicMarket } from '../services/musicMarket';
import {
  resolveMusicRegionProfile,
  type MusicRegionProfile,
} from '../services/musicRegionProfile';

/**
 * Non-React helper for background audio/cover/download services.
 * Reads the current persisted user preferences synchronously.
 */
export function getEffectiveMusicMarket(appLocale: 'pt-BR' | 'en-US' = 'pt-BR'): string {
  const prefs = useMusicPreferencesStore.getState();
  return resolveEffectiveMusicMarket(prefs.chartsMarketMode, prefs.chartsMarket, {
    appLocale,
    localGeoHint: prefs.localGeoHint ?? null,
  });
}

/**
 * Reactive hook returning the full resolved `MusicRegionProfile`.
 */
export function useMusicRegionProfile(
  appLocale: 'pt-BR' | 'en-US',
  fallbackMarketLabels?: Readonly<Record<string, string>>,
): MusicRegionProfile {
  const chartsMarket = useMusicPreferencesStore((s) => s.chartsMarket);
  const chartsMarketMode = useMusicPreferencesStore((s) => s.chartsMarketMode);
  const subRegionId = useMusicPreferencesStore((s) => s.subRegionId);
  const subRegionMode = useMusicPreferencesStore((s) => s.subRegionMode);
  const localGeoHint = useMusicPreferencesStore((s) => s.localGeoHint);

  return useMemo(
    () =>
      resolveMusicRegionProfile({
        locale: appLocale,
        marketMode: chartsMarketMode,
        savedMarket: chartsMarket,
        subRegionMode,
        savedSubRegionId: subRegionId,
        localGeoHint,
        fallbackMarketLabels,
      }),
    [appLocale, chartsMarketMode, chartsMarket, subRegionMode, subRegionId, localGeoHint, fallbackMarketLabels],
  );
}

/**
 * Reactive convenience hook when only the 2-letter ISO market code is needed.
 */
export function useEffectiveMusicMarket(appLocale: 'pt-BR' | 'en-US'): string {
  const chartsMarket = useMusicPreferencesStore((s) => s.chartsMarket);
  const chartsMarketMode = useMusicPreferencesStore((s) => s.chartsMarketMode);
  const localGeoHint = useMusicPreferencesStore((s) => s.localGeoHint);

  return useMemo(
    () =>
      resolveEffectiveMusicMarket(chartsMarketMode, chartsMarket, {
        appLocale,
        localGeoHint,
      }),
    [chartsMarketMode, chartsMarket, appLocale, localGeoHint],
  );
}
