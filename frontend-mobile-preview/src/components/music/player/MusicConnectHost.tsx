/**
 * Persistent IMAGEX Connect LAN Host (Etapa 0).
 *
 * Mounted globally in `App.tsx` alongside `MusicAudioEngine` and `MusicPlayerBar`
 * so LAN device presence, SSE events, remote control sync, and the `MusicDevicePicker`
 * (`imagex:music-toggle-devices`) stay alive across every tab of IMAGEX — not only
 * while `MusicHubShell` is mounted.
 */

import React, { useCallback, useEffect, useState } from 'react';
import type { MusicRouteState } from '../../../types/musicHub';
import { useAppStore } from '../../../store/useAppStore';
import { selectIsMusicLockedForAudio, useContentSafetyStore } from '../../../store/useContentSafetyStore';
import { useMusicPreferencesStore } from '../../../store/useMusicPreferencesStore';
import { navigateMusicRoute } from '../../../services/musicNavigation';
import { musicConnectClient } from '../../../services/musicDeviceHandoff';
import { musicLibrarySync } from '../../../services/musicLibrarySync';
import { MusicDevicePicker } from './MusicDevicePicker';

export interface MusicConnectHostProps {
  localOnly?: boolean;
}

export const MusicConnectHost: React.FC<MusicConnectHostProps> = ({ localOnly = false }) => {
  const safeModeEnabled = useContentSafetyStore(
    (s) => selectIsMusicLockedForAudio(s, localOnly),
  );
  const offlineModeManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const navigateToView = useAppStore((s) => s.navigateToView);

  const [devicesOpen, setDevicesOpen] = useState(false);

  useEffect(() => {
    if (safeModeEnabled || localOnly || offlineModeManual) {
      musicConnectClient.stop();
      musicLibrarySync.stop();
      setDevicesOpen(false);
      return;
    }
    musicConnectClient.start();
    musicLibrarySync.start();
    return () => {
      musicConnectClient.stop();
      musicLibrarySync.stop();
    };
  }, [safeModeEnabled, localOnly, offlineModeManual]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onToggleDevices = () => {
      if (safeModeEnabled || localOnly) return;
      setDevicesOpen((prev) => !prev);
    };
    window.addEventListener('imagex:music-toggle-devices', onToggleDevices);
    return () => window.removeEventListener('imagex:music-toggle-devices', onToggleDevices);
  }, [safeModeEnabled, localOnly]);

  const handleNavigate = useCallback(
    (next: MusicRouteState) => {
      navigateToView('music-lab');
      navigateMusicRoute(next);
    },
    [navigateToView],
  );

  if (localOnly) return null;

  return (
    <MusicDevicePicker
      open={devicesOpen && !safeModeEnabled}
      onClose={() => setDevicesOpen(false)}
      onNavigate={handleNavigate}
    />
  );
};
