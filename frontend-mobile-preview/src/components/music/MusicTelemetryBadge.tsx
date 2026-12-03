import React from 'react';
import { ShieldCheck, Radio, HardDrive, ArrowRightLeft } from 'lucide-react';
import type { AudioStreamMetrics, AudioTelemetry } from '../../types/musicLab';

interface MusicTelemetryBadgeProps {
  telemetry: AudioTelemetry | null;
  labels: Record<string, string>;
  compact?: boolean;
}

function formatBytes(bytes: number | null): string | null {
  if (bytes === null || bytes <= 0) return null;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatMetricsLine(metrics: AudioStreamMetrics, unknownLabel: string): string {
  const codec = metrics.codec ? metrics.codec.toUpperCase() : unknownLabel;
  const bitrate = metrics.bitrate_kbps !== null ? `~${metrics.bitrate_kbps} kbps` : unknownLabel;
  const size = formatBytes(metrics.size_bytes);
  const parts = [codec, bitrate];
  if (metrics.sample_rate_hz) parts.push(`${(metrics.sample_rate_hz / 1000).toFixed(1)} kHz`);
  if (typeof metrics.integrated_lufs === 'number' && Number.isFinite(metrics.integrated_lufs)) {
    parts.push(`${metrics.integrated_lufs.toFixed(1)} LUFS`);
  }
  if (typeof metrics.true_peak_db === 'number' && Number.isFinite(metrics.true_peak_db)) {
    parts.push(`TP ${metrics.true_peak_db.toFixed(1)} dBTP`);
  }
  if (size) parts.push(size);
  return parts.join(' • ');
}

export const MusicTelemetryBadge: React.FC<MusicTelemetryBadgeProps> = ({
  telemetry,
  labels,
  compact = false,
}) => {
  if (!telemetry) return null;

  const unknownLabel = labels.unknown || 'Unknown';
  const modeLabelMap: Record<AudioTelemetry['processing_mode'], string> = {
    stream_only: labels.modeStreamOnly || 'Streaming',
    stream_copy: labels.modeStreamCopy || 'Source Original (Remux)',
    transcoded: labels.modeTranscoded || 'Transcoded',
    transcoded_fallback: labels.modeTranscodedFallback || 'Original (adapted to AAC)',
  };

  // Strict anti-false-lossless rule: show Lossless badge ONLY when verified true
  const showLosslessBadge =
    telemetry.saved_file !== null
      ? telemetry.saved_file.is_lossless === true
      : telemetry.source.is_lossless === true;

  if (compact) {
    return (
      <div className="inline-flex flex-wrap items-center gap-1.5 text-[11px]">
        <span className="inline-flex items-center gap-1 rounded-full bg-white/10 border border-white/10 px-2 py-0.5 text-slate-200 font-medium">
          {telemetry.processing_mode === 'stream_only' ? (
            <Radio size={11} className="text-sky-400" />
          ) : telemetry.processing_mode === 'stream_copy' ? (
            <HardDrive size={11} className="text-emerald-400" />
          ) : (
            <ArrowRightLeft size={11} className="text-amber-400" />
          )}
          {modeLabelMap[telemetry.processing_mode]}
        </span>
        {showLosslessBadge && (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 border border-emerald-400/30 px-2 py-0.5 text-emerald-300 font-semibold">
            <ShieldCheck size={11} />
            {labels.losslessBadge || 'Lossless'}
          </span>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-xl bg-slate-900/80 border border-white/10 p-3 space-y-1.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 font-semibold text-slate-100">
          {telemetry.processing_mode === 'stream_only' ? (
            <Radio size={13} className="text-sky-400" />
          ) : telemetry.processing_mode === 'stream_copy' ? (
            <HardDrive size={13} className="text-emerald-400" />
          ) : (
            <ArrowRightLeft size={13} className="text-amber-400" />
          )}
          {modeLabelMap[telemetry.processing_mode]}
        </span>
        {showLosslessBadge && (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/20 border border-emerald-400/30 px-2 py-0.5 text-[11px] text-emerald-300 font-semibold">
            <ShieldCheck size={11} />
            {labels.losslessBadge || 'Lossless'}
          </span>
        )}
      </div>

      <div className="text-slate-300">
        <span className="text-slate-400 font-medium">{labels.telemetrySource || 'Source'}: </span>
        <span>{formatMetricsLine(telemetry.source, unknownLabel)}</span>
      </div>

      {telemetry.saved_file !== null && (
        <div className="text-slate-300">
          <span className="text-slate-400 font-medium">{labels.telemetrySavedFile || 'Saved file'}: </span>
          <span>{formatMetricsLine(telemetry.saved_file, unknownLabel)}</span>
        </div>
      )}

      {telemetry.fallback_reason && (
        <p className="text-[11px] text-amber-300/90 pt-0.5">
          {labels.telemetryFallbackHint || 'Adapted for playback compatibility'}: {telemetry.fallback_reason}
        </p>
      )}
    </div>
  );
};
