/**
 * Audio Output & IMAGEX Connect Device Picker (`D` shortcut — Phase 12 / U8).
 *
 * - Local Audio Output (`HTMLMediaElement.setSinkId` when supported + Safari AirPlay picker)
 * - Active LAN `IMAGEX Connect` devices (45s lease): Transfer playback (Handoff), Remote Control,
 *   Pull playback here, or Return to this device
 * - Entry point to Start / Join a LAN Jam session (Phase 13)
 */

import React, { useEffect, useState } from 'react';
import {
  Airplay,
  Check,
  Laptop2,
  Radio,
  RefreshCw,
  Smartphone,
  Speaker,
  Tablet,
  Users,
} from 'lucide-react';
import type { MusicRouteState } from '../../../types/musicHub';
import { useAppStore } from '../../../store/useAppStore';
import { useMusicPlayerStore } from '../../../store/useMusicPlayerStore';
import { useMusicPreferencesStore } from '../../../store/useMusicPreferencesStore';
import { translations } from '../../../i18n/translations';
import {
  listAudioOutputDevices,
  musicConnectClient,
  supportsAirPlayPicker,
  supportsSetSinkId,
  type ConnectDeviceInfo,
  type ConnectUiState,
} from '../../../services/musicDeviceHandoff';
import { MUSIC_AUDIO_ATTR } from '../../../services/musicPlaybackFocus';
import { MusicBottomSheet } from '../hub/parts/MusicBottomSheet';

export interface MusicDevicePickerProps {
  open: boolean;
  onClose: () => void;
  onNavigate?: (next: MusicRouteState) => void;
}

export const MusicDevicePicker: React.FC<MusicDevicePickerProps> = ({
  open,
  onClose,
  onNavigate,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const ct = t.connect;

  const connectMode = useMusicPlayerStore((s) => s.connectMode);
  const remoteDeviceId = useMusicPlayerStore((s) => s.remoteDeviceId);
  const setConnectState = useMusicPlayerStore((s) => s.setConnectState);

  const preferredSinkId = useMusicPreferencesStore((s) => s.preferredSinkId);
  const setPreferredSinkId = useMusicPreferencesStore((s) => s.setPreferredSinkId);

  const [connectState, setLocalConnectState] = useState<ConnectUiState>(() =>
    musicConnectClient.getState(),
  );
  const [audioOutputs, setAudioOutputs] = useState<MediaDeviceInfo[]>([]);
  const [refreshing, setRefreshing] = useState(false);

  const canSinkId = supportsSetSinkId();
  const canAirPlay = supportsAirPlayPicker();

  useEffect(() => musicConnectClient.subscribe(setLocalConnectState), []);

  useEffect(() => {
    if (!open) return;
    if (canSinkId) {
      void listAudioOutputDevices().then(setAudioOutputs);
    }
    void musicConnectClient.refreshDevices();
  }, [open, canSinkId]);

  const handleTriggerAirPlay = () => {
    const audioEl = document.querySelector<
      HTMLAudioElement & { webkitShowPlaybackTargetPicker?: () => void }
    >(`audio[${MUSIC_AUDIO_ATTR}="true"]`);
    audioEl?.webkitShowPlaybackTargetPicker?.();
  };

  const renderDeviceIcon = (kind: ConnectDeviceInfo['kind']) => {
    if (kind === 'mobile') return <Smartphone size={16} />;
    if (kind === 'tablet') return <Tablet size={16} />;
    return <Laptop2 size={16} />;
  };

  const otherDevices = connectState.devices.filter(
    (d) => d.device_id !== connectState.selfDeviceId,
  );

  return (
    <MusicBottomSheet
      open={open}
      onClose={onClose}
      title={ct.title}
      closeLabel={t.close}
      dragHandleLabel={t.sheet.dragHandle}
      desktopPresentation="dialog"
      desktopMaxWidth={480}
    >
      <div className="space-y-5">
        {/* Local Audio Output Section (`setSinkId` & Safari AirPlay) */}
        <section className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
              {ct.localOutputTitle}
            </h3>
            {canAirPlay && (
              <button
                type="button"
                onClick={handleTriggerAirPlay}
                className="px-2.5 py-1 rounded-full text-xs font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1.5"
              >
                <Airplay size={13} />
                AirPlay
              </button>
            )}
          </div>

          {canSinkId && audioOutputs.length > 0 ? (
            <div className="space-y-1">
              {audioOutputs.map((out) => {
                const active = (preferredSinkId || 'default') === (out.deviceId || 'default');
                return (
                  <button
                    key={out.deviceId}
                    type="button"
                    onClick={() => setPreferredSinkId(out.deviceId === 'default' ? null : out.deviceId)}
                    className={`w-full min-h-[42px] px-3 rounded-xl flex items-center justify-between gap-2 text-left text-xs font-semibold border transition-colors ${
                      active
                        ? 'bg-[var(--tl-accent-soft,rgba(56,189,248,0.16))] border-[var(--tl-accent-border,rgba(56,189,248,0.45))] text-[var(--music-accent-strong)]'
                        : 'bg-[var(--tl-bg,#0b0f19)] border-[var(--tl-border,rgba(148,163,184,0.14))] text-[var(--tl-text-primary,#f1f5f9)]'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2 min-w-0 truncate">
                      <Speaker size={15} className="shrink-0" />
                      <span className="truncate">{out.label || ct.defaultOutput}</span>
                    </span>
                    {active && <Check size={14} className="shrink-0" />}
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{ct.systemOutputHint}</p>
          )}
        </section>

        {/* IMAGEX Connect LAN Devices */}
        <section className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)] inline-flex items-center gap-1.5">
              <Radio size={13} className={connectState.connected ? 'text-emerald-400' : 'text-slate-500'} />
              {ct.lanDevicesTitle}
            </h3>
            <button
              type="button"
              onClick={() => {
                setRefreshing(true);
                void musicConnectClient.refreshDevices().finally(() => setRefreshing(false));
              }}
              aria-label={t.retry}
              className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-white"
            >
              <RefreshCw size={13} className={refreshing ? 'animate-spin' : ''} />
            </button>
          </div>

          {/* Return / Disconnect actions when controlling another device */}
          {connectMode === 'remote_controlling' && (
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => {
                  if (remoteDeviceId) {
                    void musicConnectClient.sendRemoteCommand(remoteDeviceId, 'pull_request');
                  }
                  onClose();
                }}
                className="min-h-[40px] px-3 rounded-xl text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] transition-opacity hover:opacity-95"
              >
                {ct.listenHereBtn}
              </button>
              <button
                type="button"
                onClick={() => {
                  setConnectState('local', null, null);
                  onClose();
                }}
                className="min-h-[40px] px-3 rounded-xl text-xs font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-white/5 transition-colors"
              >
                {language === 'en-US' ? 'Disconnect' : 'Desconectar'}
              </button>
            </div>
          )}

          {otherDevices.length === 0 ? (
            <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{ct.noOtherDevices}</p>
          ) : (
            <div className="space-y-2">
              {otherDevices.map((dev) => {
                const isTarget = remoteDeviceId === dev.device_id;
                const busy = connectState.pendingHandoffTarget === dev.device_id;
                return (
                  <div
                    key={dev.device_id}
                    className="p-3 rounded-xl bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border,rgba(148,163,184,0.18))] space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="text-[var(--music-accent-strong)]">{renderDeviceIcon(dev.kind)}</span>
                        <div className="min-w-0">
                          <p className="text-xs font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                            {dev.label}
                          </p>
                          <p className="text-[11px] text-[var(--tl-text-secondary,#94a3b8)] truncate">
                            {dev.sse_connected === false
                              ? ct.deviceBackgroundedStatus
                              : dev.is_playing && dev.current_title
                                ? `${ct.playingNow}: ${dev.current_title}`
                                : ct.readyStatus}
                          </p>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void musicConnectClient.handoffToDevice(dev.device_id)}
                        className="min-h-[34px] px-3 rounded-lg text-xs font-bold bg-[var(--tl-accent-soft,rgba(56,189,248,0.18))] text-[var(--music-accent-strong)] border border-[var(--tl-accent-border,rgba(56,189,248,0.4))]"
                      >
                        {busy ? t.loading : ct.handoffBtn}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setConnectState('remote_controlling', dev.device_id, dev.label);
                          onClose();
                        }}
                        className={`min-h-[34px] px-3 rounded-lg text-xs font-semibold border ${
                          isTarget
                            ? 'border-emerald-400/50 text-emerald-300'
                            : 'border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-primary,#f1f5f9)]'
                        }`}
                      >
                        {ct.controlRemoteBtn}
                      </button>
                      {dev.is_playing && (
                        <button
                          type="button"
                          onClick={() => {
                            void musicConnectClient.sendRemoteCommand(dev.device_id, 'pull_request');
                            onClose();
                          }}
                          className="min-h-[34px] px-3 rounded-lg text-xs font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-primary,#f1f5f9)]"
                        >
                          {ct.listenHereBtn}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {connectState.awaitingRemoteGestureTarget && (
            <div className="p-2.5 rounded-xl bg-sky-500/15 border border-sky-400/35 flex items-center justify-between gap-2 text-xs text-sky-100">
              <p className="font-medium leading-relaxed">
                {ct.awaitingRemoteGestureMsg.replace(
                  '{device}',
                  connectState.awaitingRemoteGestureTarget.label,
                )}
              </p>
              <button
                type="button"
                onClick={() => musicConnectClient.cancelAwaitingRemoteGesture()}
                className="px-2.5 py-1 rounded-lg border border-sky-300/40 text-[11px] font-bold shrink-0 hover:bg-sky-400/15"
              >
                {ct.cancelTransferBtn}
              </button>
            </div>
          )}

          {connectState.lastError && (
            <p className="text-xs text-amber-300 font-medium leading-relaxed">
              {connectState.lastError === 'handoff_target_not_listening'
                ? ct.handoffTargetNotListeningMsg
                : connectState.lastError === 'handoff_local_sse_disconnected'
                  ? ct.handoffLocalDisconnectedMsg
                  : connectState.lastError === 'handoff_playback_not_started'
                    ? ct.handoffPlaybackNotStartedMsg
                    : connectState.lastError === 'handoff_failed'
                      ? ct.handoffFailedMsg
                      : ct.handoffTimeoutMsg}
            </p>
          )}
        </section>

        {/* Jam Session Trigger (Phase 13 ready) */}
        {onNavigate && (
          <div className="pt-2 border-t border-[var(--tl-border,rgba(148,163,184,0.14))]">
            <button
              type="button"
              onClick={() => {
                onClose();
                onNavigate({ screen: 'jam' });
              }}
              className="w-full min-h-[42px] px-4 rounded-xl text-xs font-bold border border-[var(--tl-border-strong,rgba(148,163,184,0.26))] text-[var(--tl-text-primary,#f1f5f9)] hover:bg-white/5 flex items-center justify-center gap-2"
            >
              <Users size={15} className="text-[var(--music-accent-strong)]" />
              {ct.startJamBtn}
            </button>
          </div>
        )}
      </div>
    </MusicBottomSheet>
  );
};
