import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertOctagon,
  RotateCcw,
  Sliders,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  tStudio as tS2Studio,
  type StudioLanguage as S2StudioLanguage,
} from '../../i18n/studioTranslations';
import {
  CLIP_THRESHOLD_DBFS,
  MAX_GAIN_DB,
  MIN_GAIN_DB,
  type AudioTrackStripState,
  type MasterMeterSnapshot,
  type StudioAudioEngine,
} from '../engine/audioEngine';

export interface AudioMixerPanelProps {
  lang?: S2StudioLanguage;
  audioEngine?: StudioAudioEngine | null;
  tracks?: AudioTrackStripState[];
  masterMeter?: MasterMeterSnapshot;
  masterGainDb?: number;
  audioScrubEnabled?: boolean;
  onTrackGainChange?: (trackId: string, gainDb: number) => void;
  onTrackPanChange?: (trackId: string, pan: number) => void;
  onTrackMuteToggle?: (trackId: string, muted: boolean) => void;
  onTrackSoloToggle?: (trackId: string, solo: boolean) => void;
  onMasterGainChange?: (gainDb: number) => void;
  onToggleAudioScrub?: () => void;
  onResetClip?: () => void;
  className?: string;
}

const DEFAULT_MASTER_METER: MasterMeterSnapshot = {
  leftPeakDb: -96,
  rightPeakDb: -96,
  peakDb: -96,
  rmsDb: -96,
  isClipping: false,
  clipHoldCount: 0,
  clockDriftMs: 0,
  outputLatencyMs: 0,
  audioTimeSec: 0,
  contextState: 'uninitialized',
};

function dbToMeterPercent(db: number): number {
  if (!Number.isFinite(db) || db <= -60) return 0;
  if (db >= 0) return 100;
  return Math.round(((db + 60) / 60) * 100);
}

function meterBarColor(db: number): string {
  if (db >= CLIP_THRESHOLD_DBFS) return 'bg-red-500';
  if (db >= -6) return 'bg-amber-400';
  if (db >= -18) return 'bg-emerald-400';
  return 'bg-sky-400';
}

function formatDb(db: number): string {
  if (!Number.isFinite(db) || db <= MIN_GAIN_DB) return '-∞ dB';
  return `${db >= 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

function formatPan(lang: S2StudioLanguage, pan: number): string {
  if (Math.abs(pan) < 0.03) return tS2Studio(lang, 'studio.mixer.panCenter');
  const pct = Math.round(Math.abs(pan) * 100);
  return pan < 0
    ? tS2Studio(lang, 'studio.mixer.panLeft', { value: `${pct}%` })
    : tS2Studio(lang, 'studio.mixer.panRight', { value: `${pct}%` });
}

export const AudioMixerPanel: React.FC<AudioMixerPanelProps> = ({
  lang = 'pt-BR',
  audioEngine = null,
  tracks: controlledTracks,
  masterMeter: controlledMaster,
  masterGainDb: controlledMasterGain,
  audioScrubEnabled: controlledScrub,
  onTrackGainChange,
  onTrackPanChange,
  onTrackMuteToggle,
  onTrackSoloToggle,
  onMasterGainChange,
  onToggleAudioScrub,
  onResetClip,
  className = '',
}) => {
  const [liveTracks, setLiveTracks] = useState<AudioTrackStripState[]>(
    controlledTracks ?? []
  );
  const [liveMaster, setLiveMaster] = useState<MasterMeterSnapshot>(
    controlledMaster ?? DEFAULT_MASTER_METER
  );
  const [localMasterGain, setLocalMasterGain] = useState<number>(
    controlledMasterGain ?? audioEngine?.getMasterGainDb() ?? 0
  );
  const [localScrub, setLocalScrub] = useState<boolean>(
    controlledScrub ?? audioEngine?.isAudioScrubEnabled() ?? true
  );

  // Real-time 30Hz meter polling when attached to StudioAudioEngine
  useEffect(() => {
    if (!audioEngine) return;
    let rafId = 0;
    let lastSample = 0;

    const tick = (now: number) => {
      if (now - lastSample >= 33) {
        lastSample = now;
        const snapshot = audioEngine.sampleMeters();
        setLiveMaster(snapshot.master);
        setLiveTracks(snapshot.tracks);
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [audioEngine]);

  const tracks = controlledTracks ?? liveTracks;
  const master = controlledMaster ?? liveMaster;
  const masterGainDb = controlledMasterGain ?? localMasterGain;
  const scrubEnabled = controlledScrub ?? localScrub;

  const handleGain = (trackId: string, db: number) => {
    audioEngine?.setTrackGainDb(trackId, db);
    onTrackGainChange?.(trackId, db);
    if (audioEngine && !controlledTracks) {
      setLiveTracks(audioEngine.getTrackStates());
    }
  };

  const handlePan = (trackId: string, pan: number) => {
    audioEngine?.setTrackPan(trackId, pan);
    onTrackPanChange?.(trackId, pan);
    if (audioEngine && !controlledTracks) {
      setLiveTracks(audioEngine.getTrackStates());
    }
  };

  const handleMute = (trackId: string, muted: boolean) => {
    audioEngine?.setTrackMuted(trackId, muted);
    onTrackMuteToggle?.(trackId, muted);
    if (audioEngine && !controlledTracks) {
      setLiveTracks(audioEngine.getTrackStates());
    }
  };

  const handleSolo = (trackId: string, solo: boolean) => {
    audioEngine?.setTrackSolo(trackId, solo);
    onTrackSoloToggle?.(trackId, solo);
    if (audioEngine && !controlledTracks) {
      setLiveTracks(audioEngine.getTrackStates());
    }
  };

  const handleMasterGain = (db: number) => {
    audioEngine?.setMasterGainDb(db);
    setLocalMasterGain(db);
    onMasterGainChange?.(db);
  };

  const handleToggleScrub = () => {
    const next = !scrubEnabled;
    audioEngine?.setAudioScrubEnabled(next);
    setLocalScrub(next);
    onToggleAudioScrub?.();
  };

  const handleResetClip = () => {
    audioEngine?.resetClipIndicators();
    onResetClip?.();
    if (audioEngine) {
      const snapshot = audioEngine.sampleMeters();
      setLiveMaster(snapshot.master);
      setLiveTracks(snapshot.tracks);
    }
  };

  return (
    <section
      className={`flex flex-col bg-zinc-950/95 text-zinc-100 overflow-x-hidden ${className}`}
      aria-label={tS2Studio(lang, 'studio.mixer.title')}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900/75 px-4 py-3">
        <div>
          <div className="flex items-center gap-2">
            <Sliders className="h-4 w-4 text-sky-400" />
            <h3 className="text-sm font-semibold text-zinc-100">
              {tS2Studio(lang, 'studio.mixer.title')}
            </h3>
            <span className="hidden sm:inline-flex items-center gap-1 rounded-full border border-zinc-700 bg-zinc-800/80 px-2 py-0.5 text-[10px] font-medium text-zinc-300">
              <Activity className="h-3 w-3 text-emerald-400" />
              {tS2Studio(lang, 'studio.mixer.streamDecoupled')}
            </span>
          </div>
          <p className="text-[11px] text-zinc-400">
            {tS2Studio(lang, 'studio.mixer.subtitle')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-lg border border-zinc-800 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-300">
            {tS2Studio(lang, 'studio.mixer.clockDrift', {
              driftMs: master.clockDriftMs.toFixed(1),
            })}
          </span>

          <button
            type="button"
            onClick={handleToggleScrub}
            aria-pressed={scrubEnabled}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
              scrubEnabled
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                : 'border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200'
            }`}
          >
            {scrubEnabled ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
            {tS2Studio(lang, 'studio.mixer.scrubToggle').replace(/\s*\(Shift\+S\)\s*/i, '')}
            <span className="hidden md:inline text-[10px] opacity-75">(Shift+S)</span>
          </button>

          {master.isClipping && (
            <button
              type="button"
              onClick={handleResetClip}
              className="inline-flex items-center gap-1 rounded-lg border border-red-500/50 bg-red-500/20 px-2.5 py-1 text-xs font-semibold text-red-200 hover:bg-red-500/30"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {tS2Studio(lang, 'studio.mixer.resetClip')}
            </button>
          )}
        </div>
      </div>

      {/* Strips + Master Bus Layout */}
      <div className="flex flex-col divide-y divide-zinc-800">
        {/* Track Channel Strips */}
        <div className="flex flex-1 gap-3 overflow-x-auto p-3.5">
          {tracks.length === 0 ? (
            <div className="flex min-h-[160px] w-full items-center justify-center rounded-xl border border-dashed border-zinc-800 bg-zinc-900/40 px-4 text-xs text-zinc-400">
              {tS2Studio(lang, 'studio.mixer.trackEmpty')}
            </div>
          ) : (
            tracks.map((track) => {
              const meterPct = dbToMeterPercent(track.peakDb);
              return (
                <div
                  key={track.trackId}
                  className="flex w-44 shrink-0 flex-col justify-between rounded-xl border border-zinc-800 bg-zinc-900/70 p-3"
                >
                  {/* Track Header + Clip Dot */}
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-semibold text-zinc-100">
                      {track.label}
                    </span>
                    <span
                      title={
                        track.clipping
                          ? tS2Studio(lang, 'studio.mixer.clipIndicator', {
                              threshold: CLIP_THRESHOLD_DBFS,
                            })
                          : tS2Studio(lang, 'studio.mixer.clipOk')
                      }
                      className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                        track.clipping ? 'bg-red-500 shadow-[0_0_8px_#ef4444]' : 'bg-zinc-700'
                      }`}
                    />
                  </div>

                  {/* Mini VU Bar */}
                  <div className="my-2.5 h-2 w-full overflow-hidden rounded-full bg-zinc-950 border border-zinc-800">
                    <div
                      className={`h-full transition-all duration-75 ${meterBarColor(track.peakDb)}`}
                      style={{ width: `${meterPct}%` }}
                    />
                  </div>

                  {/* Gain Slider */}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-zinc-400">{tS2Studio(lang, 'studio.mixer.gain')}</span>
                      <span className="font-mono text-zinc-200">{formatDb(track.gainDb)}</span>
                    </div>
                    <input
                      type="range"
                      min={MIN_GAIN_DB}
                      max={MAX_GAIN_DB}
                      step={0.5}
                      value={track.gainDb}
                      onDoubleClick={() => handleGain(track.trackId, 0)}
                      onChange={(e) => handleGain(track.trackId, parseFloat(e.target.value))}
                      title={tS2Studio(lang, 'studio.mixer.doubleClickReset')}
                      className="w-full accent-sky-400 cursor-pointer"
                    />
                  </div>

                  {/* Pan Slider */}
                  <div className="mt-2.5 space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-zinc-400">{tS2Studio(lang, 'studio.mixer.pan')}</span>
                      <span className="font-mono text-zinc-200">
                        {formatPan(lang, track.pan)}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={-1}
                      max={1}
                      step={0.05}
                      value={track.pan}
                      onDoubleClick={() => handlePan(track.trackId, 0)}
                      onChange={(e) => handlePan(track.trackId, parseFloat(e.target.value))}
                      className="w-full accent-indigo-400 cursor-pointer"
                    />
                  </div>

                  {/* Mute / Solo Buttons */}
                  <div className="mt-3 grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleMute(track.trackId, !track.muted)}
                      aria-pressed={track.muted}
                      title={tS2Studio(lang, 'studio.mixer.mute')}
                      className={`rounded-lg border py-1.5 text-xs font-bold transition ${
                        track.muted
                          ? 'border-red-500/60 bg-red-500/20 text-red-300'
                          : 'border-zinc-700 bg-zinc-950 text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {tS2Studio(lang, 'studio.mixer.muteShort')}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSolo(track.trackId, !track.solo)}
                      aria-pressed={track.solo}
                      title={tS2Studio(lang, 'studio.mixer.solo')}
                      className={`rounded-lg border py-1.5 text-xs font-bold transition ${
                        track.solo
                          ? 'border-amber-500/60 bg-amber-500/20 text-amber-300'
                          : 'border-zinc-700 bg-zinc-950 text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {tS2Studio(lang, 'studio.mixer.soloShort')}
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Master Bus VU Meter */}
        <div className="flex w-full shrink-0 flex-col justify-between bg-zinc-900/90 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold uppercase tracking-wider text-sky-300">
              {tS2Studio(lang, 'studio.mixer.masterBus')}
            </span>
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold ${
                master.isClipping
                  ? 'bg-red-500/25 text-red-300 border border-red-500/50 animate-pulse'
                  : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
              }`}
            >
              {master.isClipping && <AlertOctagon className="h-3 w-3" />}
              {master.isClipping
                ? tS2Studio(lang, 'studio.mixer.clipIndicator', {
                    threshold: CLIP_THRESHOLD_DBFS,
                  })
                : tS2Studio(lang, 'studio.mixer.clipOk')}
            </span>
          </div>

          {/* Stereo L/R Bars */}
          <div className="my-3 space-y-2">
            {[
              { label: tS2Studio(lang, 'studio.mixer.leftChannel'), db: master.leftPeakDb },
              { label: tS2Studio(lang, 'studio.mixer.rightChannel'), db: master.rightPeakDb },
            ].map((ch) => (
              <div key={ch.label} className="flex items-center gap-2">
                <span className="w-4 font-mono text-[11px] font-bold text-zinc-400">
                  {ch.label}
                </span>
                <div className="relative h-3 flex-1 overflow-hidden rounded-full border border-zinc-800 bg-zinc-950">
                  <div
                    className={`h-full transition-all duration-75 ${meterBarColor(ch.db)}`}
                    style={{ width: `${dbToMeterPercent(ch.db)}%` }}
                  />
                  {/* -0.5 dBFS Clipping Threshold Marker */}
                  <div
                    className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-red-500/70"
                    style={{ left: '99%' }}
                  />
                </div>
                <span className="w-14 text-right font-mono text-[10px] text-zinc-300">
                  {formatDb(ch.db)}
                </span>
              </div>
            ))}

            <div className="flex items-center justify-between pt-1 font-mono text-[11px] text-zinc-400">
              <span>
                {tS2Studio(lang, 'studio.mixer.peakLabel')}: {formatDb(master.peakDb)}
              </span>
              <span>
                {tS2Studio(lang, 'studio.mixer.rmsLabel')}: {formatDb(master.rmsDb)}
              </span>
            </div>
          </div>

          {/* Master Gain Slider */}
          <div className="space-y-1 border-t border-zinc-800 pt-2.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-zinc-400">{tS2Studio(lang, 'studio.mixer.gain')}</span>
              <span className="font-mono font-semibold text-sky-300">
                {formatDb(masterGainDb)}
              </span>
            </div>
            <input
              type="range"
              min={MIN_GAIN_DB}
              max={MAX_GAIN_DB}
              step={0.5}
              value={masterGainDb}
              onDoubleClick={() => handleMasterGain(0)}
              onChange={(e) => handleMasterGain(parseFloat(e.target.value))}
              title={tS2Studio(lang, 'studio.mixer.doubleClickReset')}
              className="w-full accent-sky-400 cursor-pointer"
            />
          </div>
        </div>
      </div>
    </section>
  );
};

export default AudioMixerPanel;
