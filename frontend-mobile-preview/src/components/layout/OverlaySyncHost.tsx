import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { useMusicPlayerStore } from '../../store/useMusicPlayerStore';
import {
  selectIsMusicLockedBySafeMode,
  useContentSafetyStore,
} from '../../store/useContentSafetyStore';
import { isNotificationVisibleInSafeMode } from '../../services/safeModeRuntime';
import { useMusicPlayerCover } from '../../hooks/useMusicEditionCover';
import { getPlaybackTimeSec, subscribePlaybackTime } from '../music/player/MusicAudioEngine';
import { musicTransport } from '../../services/musicTransportController';
import { musicConnectClient } from '../../services/musicDeviceHandoff';
import {
  createOverlayChannel,
  type OverlayBridgeMessage,
  type OverlayStateSnapshot,
} from '../../services/overlaySyncBridge';

/**
 * Headless host mounted in the main ImageX window.
 * Broadcasts live Music Player + Notification Center + Theme state to the secondary
 * `#/overlay-notifications` PyWebView window and executes transport/notification commands.
 */
export const OverlaySyncHost: React.FC = () => {
  const settings = useAppStore((s) => s.settings);
  const notifications = useAppStore((s) => s.notifications);
  const albums = useAppStore((s) => s.albums);
  const markNotificationsAsRead = useAppStore((s) => s.markNotificationsAsRead);
  const markNotificationRead = useAppStore((s) => s.markNotificationRead);
  const clearReadNotifications = useAppStore((s) => s.clearReadNotifications);
  const dismissServerNotification = useAppStore((s) => s.dismissServerNotification);
  const clearAllNotifications = useAppStore((s) => s.clearAllNotifications);

  const safeModeEnabled = useContentSafetyStore((s) => s.enabled);
  const musicSafeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);

  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const status = useMusicPlayerStore((s) => s.status);
  const durationSec = useMusicPlayerStore((s) => s.durationSec);
  const volume = useMusicPlayerStore((s) => s.volume);
  const muted = useMusicPlayerStore((s) => s.muted);
  const dismissPlayer = useMusicPlayerStore((s) => s.dismissPlayer);

  const language: 'pt-BR' | 'en-US' = settings.language === 'en-US' ? 'en-US' : 'pt-BR';
  const localCover = useMusicPlayerCover(currentEntry, language);
  const [clockSec, setClockSec] = useState<number>(() => getPlaybackTimeSec());

  const lastTickBroadcastRef = useRef<number>(0);
  const seekGuardRef = useRef<{ target: number; until: number } | null>(null);

  useEffect(() => {
    return subscribePlaybackTime((sec) => {
      const now = Date.now();
      const guard = seekGuardRef.current;
      if (guard) {
        if (Math.abs(sec - guard.target) <= 2.0 || now >= guard.until) {
          seekGuardRef.current = null;
        } else {
          // Ignore stale pre-seek <audio> timeupdate ticks while the new position settles
          return;
        }
      }
      if (now - lastTickBroadcastRef.current >= 250 || sec === 0) {
        lastTickBroadcastRef.current = now;
        setClockSec(sec);
      }
    });
  }, []);

  const visibleNotifications = useMemo(() => {
    if (!safeModeEnabled) return notifications;
    return notifications.filter((n) =>
      isNotificationVisibleInSafeMode(n, albums, musicSafeLocked),
    );
  }, [notifications, albums, safeModeEnabled, musicSafeLocked]);

  const snapshot = useMemo<OverlayStateSnapshot>(
    () => ({
      language,
      theme: settings.theme || 'dark',
      disableAllAnimations: Boolean(settings.disableAllAnimations),
      safeModeLocked: musicSafeLocked,
      notifications: visibleNotifications,
      music: {
        hasTrack: Boolean(currentEntry),
        title: currentEntry
          ? currentEntry.version_tag
            ? `${currentEntry.title} (${currentEntry.version_tag})`
            : currentEntry.title
          : '',
        artist: currentEntry?.artist_display || '',
        coverUrl: localCover || null,
        isPlaying: status === 'playing',
        playPending: status === 'resolving' || status === 'buffering',
        currentTimeSec: clockSec,
        durationSec,
        volume: typeof volume === 'number' && Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 0.9,
        muted: Boolean(muted),
      },
    }),
    [
      language,
      settings.theme,
      settings.disableAllAnimations,
      musicSafeLocked,
      visibleNotifications,
      currentEntry,
      localCover,
      status,
      clockSec,
      durationSec,
      volume,
      muted,
    ],
  );

  const snapshotRef = useRef<OverlayStateSnapshot>(snapshot);
  snapshotRef.current = snapshot;
  const channelRef = useRef<BroadcastChannel | null>(null);

  const postSnapshot = useCallback(() => {
    try {
      channelRef.current?.postMessage({
        type: 'state-snapshot',
        payload: snapshotRef.current,
      } satisfies OverlayBridgeMessage);
    } catch {
      // Ignore closed channel
    }
  }, []);

  useEffect(() => {
    const ch = createOverlayChannel();
    channelRef.current = ch;
    if (!ch) return;

    const onMessage = (event: MessageEvent<OverlayBridgeMessage>) => {
      const msg = event.data;
      if (!msg) return;
      switch (msg.type) {
        case 'request-state':
          postSnapshot();
          void useAppStore.getState().syncServerNotifications();
          break;
        case 'toggle-play':
          lastTickBroadcastRef.current = 0;
          musicTransport.togglePlay();
          break;
        case 'next-track':
          seekGuardRef.current = null;
          lastTickBroadcastRef.current = 0;
          setClockSec(0);
          musicTransport.next();
          break;
        case 'prev-track': {
          seekGuardRef.current = null;
          lastTickBroadcastRef.current = 0;
          const livePos = getPlaybackTimeSec();
          musicTransport.previous(livePos);
          if (livePos > 3) {
            seekGuardRef.current = { target: 0, until: Date.now() + 900 };
            setClockSec(0);
          }
          break;
        }
        case 'seek': {
          const targetSec = Math.max(0, Number.isFinite(msg.sec) ? msg.sec : 0);
          seekGuardRef.current = { target: targetSec, until: Date.now() + 900 };
          lastTickBroadcastRef.current = 0;
          musicTransport.seek(targetSec);
          setClockSec(targetSec);
          break;
        }
        case 'set-volume': {
          const nextVol = Number.isFinite(msg.volume) ? Math.max(0, Math.min(1, msg.volume)) : 0.9;
          musicTransport.setVolume(nextVol);
          break;
        }
        case 'toggle-mute':
          musicTransport.toggleMute();
          break;
        case 'stop-music':
          seekGuardRef.current = null;
          lastTickBroadcastRef.current = 0;
          musicConnectClient.clearAwaitingGesture();
          dismissPlayer();
          break;
        case 'mark-all-read':
          markNotificationsAsRead();
          break;
        case 'clear-all-notifications':
          void clearAllNotifications();
          break;
        case 'dismiss-notification':
          void dismissServerNotification(msg.id);
          break;
        default: {
          const extMsg = msg as unknown as { type?: string; id?: string; isRead?: boolean };
          if (extMsg.type === 'mark-read' && typeof extMsg.id === 'string' && extMsg.id) {
            void markNotificationRead(extMsg.id, extMsg.isRead ?? true);
          } else if (extMsg.type === 'clear-read-notifications') {
            void clearReadNotifications();
          }
          break;
        }
      }
    };

    ch.addEventListener('message', onMessage);
    postSnapshot();

    return () => {
      ch.removeEventListener('message', onMessage);
      ch.close();
      channelRef.current = null;
    };
  }, [clearAllNotifications, clearReadNotifications, dismissPlayer, dismissServerNotification, markNotificationRead, markNotificationsAsRead, postSnapshot]);

  useEffect(() => {
    postSnapshot();
  }, [snapshot, postSnapshot]);

  return null;
};
