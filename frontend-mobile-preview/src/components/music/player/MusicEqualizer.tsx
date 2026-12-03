/**
 * 5-Band Equalizer (Inline for Preferences + Modal `E` via MusicBottomSheet) — Phase 9 / U5.
 *
 * - 7 canonical presets (`flat`, `bass`, `voice`, `acoustic`, `electronic`, `rock`, `night`)
 * - Up to 10 custom presets persisted in `useMusicPreferencesStore`
 * - Interactive SVG `MusicEqualizerCurve` + 5 vertical sliders (-12 to +12 dB, step 1 dB)
 */

import React, { useState } from 'react';
import { RotateCcw, Save, SlidersHorizontal, Trash2 } from 'lucide-react';
import { useAppStore } from '../../../store/useAppStore';
import {
  CANONICAL_EQ_PRESETS,
  useMusicPreferencesStore,
} from '../../../store/useMusicPreferencesStore';
import { translations } from '../../../i18n/translations';
import { MusicBottomSheet } from '../hub/parts/MusicBottomSheet';
import { EQ_BAND_LABELS, MusicEqualizerCurve } from './MusicEqualizerCurve';

export interface MusicEqualizerProps {
  inline?: boolean;
  open?: boolean;
  onClose?: () => void;
}

const CANONICAL_IDS = Object.keys(CANONICAL_EQ_PRESETS) as Array<keyof typeof CANONICAL_EQ_PRESETS>;

export const MusicEqualizer: React.FC<MusicEqualizerProps> = ({
  inline = false,
  open = false,
  onClose,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const eqT = t.equalizer;

  const eqEnabled = useMusicPreferencesStore((s) => s.eqEnabled);
  const eqPresetId = useMusicPreferencesStore((s) => s.eqPresetId);
  const eqBands = useMusicPreferencesStore((s) => s.eqBands);
  const customEqPresets = useMusicPreferencesStore((s) => s.customEqPresets);
  const setEqEnabled = useMusicPreferencesStore((s) => s.setEqEnabled);
  const selectEqPreset = useMusicPreferencesStore((s) => s.selectEqPreset);
  const setEqBand = useMusicPreferencesStore((s) => s.setEqBand);
  const resetEq = useMusicPreferencesStore((s) => s.resetEq);
  const saveCustomEqPreset = useMusicPreferencesStore((s) => s.saveCustomEqPreset);
  const deleteCustomEqPreset = useMusicPreferencesStore((s) => s.deleteCustomEqPreset);

  const [newPresetName, setNewPresetName] = useState('');

  const handleSaveCustom = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPresetName.trim()) return;
    const saved = saveCustomEqPreset(newPresetName);
    if (saved) setNewPresetName('');
  };

  const isCustomSelected = customEqPresets.some((p) => p.id === eqPresetId);

  const body = (
    <div className="space-y-4">
      {/* Switch + Preset Selector + Reset */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <label className="inline-flex items-center gap-2.5 cursor-pointer">
          <input
            type="checkbox"
            checked={eqEnabled}
            onChange={(e) => setEqEnabled(e.target.checked)}
            className="w-4 h-4 accent-[var(--tl-accent,#38bdf8)]"
          />
          <span className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1.5">
            <SlidersHorizontal size={15} className="text-[var(--music-accent-strong)]" />
            {eqT.enableLabel}
          </span>
        </label>

        <div className="flex items-center gap-2">
          <select
            value={eqPresetId}
            onChange={(e) => selectEqPreset(e.target.value)}
            aria-label={eqT.presetLabel}
            className="h-9 px-3 rounded-xl text-xs font-semibold bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-primary,#f1f5f9)]"
          >
            {CANONICAL_IDS.map((pid) => (
              <option key={pid} value={pid}>
                {eqT.presets[pid as keyof typeof eqT.presets] || pid}
              </option>
            ))}
            {customEqPresets.map((cp) => (
              <option key={cp.id} value={cp.id}>
                {cp.name}
              </option>
            ))}
            {eqPresetId === 'custom' && <option value="custom">{eqT.customUnsaved}</option>}
          </select>

          {isCustomSelected && (
            <button
              type="button"
              onClick={() => deleteCustomEqPreset(eqPresetId)}
              aria-label={t.library.removeSelected}
              className="w-9 h-9 rounded-xl flex items-center justify-center border border-rose-500/30 text-rose-400 hover:bg-rose-500/10"
            >
              <Trash2 size={14} />
            </button>
          )}

          <button
            type="button"
            onClick={resetEq}
            className="h-9 px-3 rounded-xl text-xs font-semibold border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] inline-flex items-center gap-1.5"
          >
            <RotateCcw size={13} />
            {eqT.resetBtn}
          </button>
        </div>
      </div>

      {/* Real-time SVG Curve */}
      <MusicEqualizerCurve
        bands={eqBands}
        enabled={eqEnabled}
        onChangeBand={(idx, db) => {
          if (!eqEnabled) setEqEnabled(true);
          setEqBand(idx, db);
        }}
      />

      {/* 5 Band Sliders (-12 to +12 dB) */}
      <div className="grid grid-cols-5 gap-2 pt-1">
        {EQ_BAND_LABELS.map((freqLabel, idx) => {
          const val = eqBands[idx];
          return (
            <div key={freqLabel} className="flex flex-col items-center gap-1.5">
              <span className="text-[11px] font-mono tabular-nums text-[var(--music-accent-strong)]">
                {val > 0 ? `+${val}` : val} dB
              </span>
              <input
                type="range"
                min={-12}
                max={12}
                step={1}
                value={val}
                aria-label={`${freqLabel} gain`}
                onChange={(e) => {
                  if (!eqEnabled) setEqEnabled(true);
                  setEqBand(idx as 0 | 1 | 2 | 3 | 4, Number(e.target.value));
                }}
                className="w-full accent-[var(--tl-accent,#38bdf8)] cursor-pointer"
              />
              <span className="text-[11px] font-mono text-[var(--tl-text-secondary,#94a3b8)]">
                {freqLabel}
              </span>
            </div>
          );
        })}
      </div>

      {/* Save Custom Preset (up to 10) */}
      <form
        onSubmit={handleSaveCustom}
        className="pt-2 border-t border-[var(--tl-border,rgba(148,163,184,0.12))] flex items-center gap-2"
      >
        <input
          type="text"
          maxLength={40}
          value={newPresetName}
          onChange={(e) => setNewPresetName(e.target.value)}
          placeholder={eqT.savePresetPlaceholder}
          disabled={customEqPresets.length >= 10}
          className="flex-1 min-h-[38px] px-3 rounded-xl text-sm bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border-strong,rgba(148,163,184,0.22))] text-[var(--tl-text-primary,#f1f5f9)]"
        />
        <button
          type="submit"
          disabled={!newPresetName.trim() || customEqPresets.length >= 10}
          className="min-h-[38px] px-3.5 rounded-xl text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] inline-flex items-center gap-1.5 disabled:opacity-40"
        >
          <Save size={13} />
          {eqT.savePresetBtn}
        </button>
      </form>
    </div>
  );

  if (inline) {
    return (
      <div className="rounded-2xl p-4 sm:p-5 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.55))] border border-[var(--tl-border,rgba(148,163,184,0.16))]">
        {body}
      </div>
    );
  }

  return (
    <MusicBottomSheet
      open={open}
      onClose={() => onClose?.()}
      title={eqT.title}
      closeLabel={t.close}
      dragHandleLabel={t.sheet.dragHandle}
      desktopPresentation="dialog"
      desktopMaxWidth={560}
      containsInput
    >
      <div className="p-4">{body}</div>
    </MusicBottomSheet>
  );
};
