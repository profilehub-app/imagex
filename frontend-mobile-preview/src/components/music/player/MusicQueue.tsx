/**
 * 3-Layer Music Queue & Session History Component (Phase 8 / U4 — Plan 3 §4.1 & §6).
 *
 * - Layer 1: "Próximas na fila" (`userQueue`) + "Limpar fila" with 5s Undo callback
 * - Layer 2: "Próximas de: [Origem]" (`contextQueue`)
 * - Layer 3: "Adicionadas pelo Autoplay" (`autoplayQueue`) + inline Autoplay switch
 * - "Salvar fila como playlist" CTA + sub-tab switcher to "Histórico" (`sessionHistory`)
 */

import { MusicActionButton } from '../hub/parts/MusicActionButton';
import { MusicToggleSwitch } from '../hub/parts/MusicToggleSwitch';
import { MusicSafeImage } from '../hub/parts/MusicSafeImage';
import React, { useState } from 'react';
import {
  Disc3,
  History,
  ListMusic,
  ListPlus,
  Play,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { MusicQueueEntry } from '../../../types/musicHub';
import { useAppStore } from '../../../store/useAppStore';
import { useMusicPlayerStore } from '../../../store/useMusicPlayerStore';
import { useMusicPreferencesStore } from '../../../store/useMusicPreferencesStore';
import { useMusicStore } from '../../../store/useMusicStore';
import { translations } from '../../../i18n/translations';
import { toIdbCoverUri } from '../../../services/musicCoverArt';
import { useMusicPlayerCover } from '../../../hooks/useMusicEditionCover';
import { formatMusicClock } from './MusicTransport';

export interface MusicQueueProps {
  onShowUndoToast?: (message: string, onUndo: () => void) => void;
  onSavedPlaylist?: (playlistId: string) => void;
}

export const MusicQueue: React.FC<MusicQueueProps> = ({ onShowUndoToast, onSavedPlaylist }) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const qt = t.player;

  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const currentCover = useMusicPlayerCover(currentEntry, language);
  const contextSource = useMusicPlayerStore((s) => s.contextSource);
  const userQueue = useMusicPlayerStore((s) => s.userQueue);
  const contextQueue = useMusicPlayerStore((s) => s.contextQueue);
  const autoplayQueue = useMusicPlayerStore((s) => s.autoplayQueue);
  const sessionHistory = useMusicPlayerStore((s) => s.sessionHistory);
  const removeQueueEntry = useMusicPlayerStore((s) => s.removeQueueEntry);
  const clearUserQueue = useMusicPlayerStore((s) => s.clearUserQueue);
  const restoreUserQueue = useMusicPlayerStore((s) => s.restoreUserQueue);
  const jumpToQueueEntry = useMusicPlayerStore((s) => s.jumpToQueueEntry);
  const playEntries = useMusicPlayerStore((s) => s.playEntries);

  const autoplayEnabled = useMusicPreferencesStore((s) => s.autoplayEnabled);
  const setAutoplayEnabled = useMusicPreferencesStore((s) => s.setAutoplayEnabled);

  const createPlaylist = useMusicStore((s) => s.createPlaylist);
  const addToPlaylist = useMusicStore((s) => s.addToPlaylist);

  const [tab, setTab] = useState<'queue' | 'history'>('queue');
  const [savingPlaylist, setSavingPlaylist] = useState(false);

  const handleClearUserQueue = () => {
    const prev = clearUserQueue();
    if (prev.length > 0 && onShowUndoToast) {
      onShowUndoToast(qt.queueClearedUndo, () => restoreUserQueue(prev));
    }
  };

  const handleRemoveItem = (layer: 'user' | 'context' | 'autoplay', entry: MusicQueueEntry) => {
    const removed = removeQueueEntry(layer, entry.entry_id);
    if (removed && layer === 'user' && onShowUndoToast) {
      onShowUndoToast(t.library.removedUndo, () => {
        useMusicPlayerStore.getState().addToUserQueue(removed);
      });
    }
  };

  const handleSaveQueueAsPlaylist = async () => {
    if (savingPlaylist) return;
    const all = [
      ...(currentEntry ? [currentEntry] : []),
      ...userQueue,
      ...contextQueue,
    ].filter((e) => e.kind === 'song' && e.recording_id);
    if (all.length === 0) return;
    setSavingPlaylist(true);
    try {
      const name = contextSource?.title
        ? `${qt.queuePlaylistPrefix}: ${contextSource.title}`.slice(0, 120)
        : qt.queuePlaylistDefault;
      const pl = await createPlaylist(name, '');
      for (const item of all) {
        if (item.recording_id) {
          await addToPlaylist(pl.playlist_id, item.recording_id, item.release_id);
        }
      }
      onSavedPlaylist?.(pl.playlist_id);
    } finally {
      setSavingPlaylist(false);
    }
  };

  const renderRow = (
    entry: MusicQueueEntry,
    layer: 'user' | 'context' | 'autoplay' | 'history',
    onClick: () => void,
  ) => (
    <div
      key={entry.entry_id}
      className="flex items-center gap-2.5 px-2.5 py-2 rounded-xl hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] group transition-colors"
    >
      <button type="button" onClick={onClick} className="flex-1 min-w-0 flex items-center gap-2.5 text-left">
        <div className="w-10 h-10 rounded-lg overflow-hidden shrink-0 bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center">
          <MusicSafeImage
            src={entry.art?.path ? entry.art.path : null}
            fallbackSrc={toIdbCoverUri(entry.cover_blob_key)}
            alt={entry.title}
            className="w-full h-full object-cover"
            fallback={(
              <Disc3 size={16} className="text-[var(--tl-text-secondary,#94a3b8)]" />
            )}
          />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
            {entry.version_tag ? `${entry.title} (${entry.version_tag})` : entry.title}
          </p>
          <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
            {entry.artist_display}
            {entry.added_by_name ? ` · ${entry.added_by_name}` : ''}
          </p>
        </div>
        {entry.duration_ms ? (
          <span className="text-xs font-mono tabular-nums text-[var(--tl-text-secondary,#94a3b8)] shrink-0">
            {formatMusicClock(entry.duration_ms / 1000)}
          </span>
        ) : null}
      </button>

      {layer !== 'history' && (
        <button
          type="button"
          onClick={() => handleRemoveItem(layer, entry)}
          aria-label={t.close}
          className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-rose-400 opacity-70 group-hover:opacity-100"
        >
          <X size={14} />
        </button>
      )}
    </div>
  );

  return (
    <div className="space-y-4">
      {/* Sub-tabs: Queue vs History + Save Queue as Playlist */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="h-9 inline-flex items-stretch rounded-full p-0.5 bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]">
          <button
            type="button"
            onClick={() => setTab('queue')}
            className={`music-tier1 px-3 rounded-full text-xs font-bold inline-flex items-center justify-center leading-tight gap-1.5 ${
              tab === 'queue'
                ? 'bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]'
                : 'text-[var(--tl-text-secondary,#94a3b8)]'
            }`}
          >
            <ListMusic size={13} />
            {qt.tabQueue}
          </button>
          <button
            type="button"
            onClick={() => setTab('history')}
            className={`music-tier1 px-3 rounded-full text-xs font-bold inline-flex items-center justify-center leading-tight gap-1.5 ${
              tab === 'history'
                ? 'bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]'
                : 'text-[var(--tl-text-secondary,#94a3b8)]'
            }`}
          >
            <History size={13} />
            {qt.tabHistory}
          </button>
        </div>

        {tab === 'queue' && (currentEntry || userQueue.length > 0 || contextQueue.length > 0) && (
          <MusicActionButton
            busy={savingPlaylist}
            disabled={savingPlaylist}
            onClick={() => void handleSaveQueueAsPlaylist()}
            icon={<ListPlus size={14} />}
            iconSize={14}
            label={qt.saveQueueAsPlaylist}
            className="h-9 text-xs font-semibold disabled:opacity-50"
            shellClassName="px-3 border-[var(--tl-border-strong,rgba(148,163,184,0.24))]"
          />
        )}
      </div>

      {tab === 'queue' ? (
        <div className="space-y-4">
          {/* Currently Playing */}
          {currentEntry && (
            <section className="space-y-1.5">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-[var(--music-accent-strong)] px-2">
                {qt.nowPlayingHeading}
              </h3>
              <div className="flex items-center gap-2.5 px-2.5 py-2 rounded-xl bg-[var(--tl-accent-soft,rgba(56,189,248,0.14))] border border-[var(--tl-accent-border,rgba(56,189,248,0.35))]">
                <div className="w-10 h-10 rounded-lg overflow-hidden shrink-0 bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center">
                  <MusicSafeImage
                    src={currentCover}
                    alt={currentEntry.title}
                    className="w-full h-full object-cover"
                    fallback={(
                      <Play size={14} className="text-[var(--music-accent-strong)]" />
                    )}
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                    {currentEntry.version_tag
                      ? `${currentEntry.title} (${currentEntry.version_tag})`
                      : currentEntry.title}
                  </p>
                  <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
                    {currentEntry.artist_display}
                  </p>
                </div>
              </div>
            </section>
          )}

          {/* Layer 1: userQueue ("Próximas na fila") */}
          {userQueue.length > 0 && (
            <section className="space-y-1">
              <div className="flex items-center justify-between px-2">
                <h3 className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
                  {qt.layerUserQueue} ({userQueue.length})
                </h3>
                <button
                  type="button"
                  onClick={handleClearUserQueue}
                  className="text-xs font-semibold text-rose-400 hover:underline inline-flex items-center gap-1"
                >
                  <Trash2 size={12} />
                  {qt.clearUserQueue}
                </button>
              </div>
              {userQueue.map((entry) =>
                renderRow(entry, 'user', () => jumpToQueueEntry('user', entry.entry_id)),
              )}
            </section>
          )}

          {/* Layer 2: contextQueue ("Próximas de: [Origem]") */}
          {contextQueue.length > 0 && (
            <section className="space-y-1">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)] px-2 truncate">
                {contextSource?.title
                  ? qt.layerContextFrom.replace('{source}', contextSource.title)
                  : qt.layerContextDefault}
              </h3>
              {contextQueue.slice(0, 50).map((entry) =>
                renderRow(entry, 'context', () => jumpToQueueEntry('context', entry.entry_id)),
              )}
            </section>
          )}

          {/* Layer 3: autoplayQueue ("Adicionadas pelo Autoplay") + Inline Switch */}
          <section className="space-y-1.5 pt-2 border-t border-[var(--tl-border,rgba(148,163,184,0.12))]">
            <div className="flex items-center justify-between gap-2 px-2">
              <div className="flex items-center gap-1.5">
                <Sparkles size={13} className="text-[var(--music-accent-strong)]" />
                <h3 className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
                  {qt.layerAutoplay}
                </h3>
              </div>
              <label className="inline-flex items-center gap-2 cursor-pointer text-xs font-semibold text-[var(--tl-text-primary,#f1f5f9)]">
                <MusicToggleSwitch
                  checked={autoplayEnabled}
                  onChange={(checked) => setAutoplayEnabled(checked)}
                />
                {qt.autoplayToggle}
              </label>
            </div>
            {autoplayEnabled && autoplayQueue.length > 0 && (
              <div className="space-y-0.5">
                {autoplayQueue.map((entry) =>
                  renderRow(entry, 'autoplay', () => jumpToQueueEntry('autoplay', entry.entry_id)),
                )}
              </div>
            )}
          </section>
        </div>
      ) : (
        <div className="space-y-1">
          {sessionHistory.length === 0 ? (
            <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] px-2 py-4 text-center">
              {qt.emptyHistory}
            </p>
          ) : (
            sessionHistory.map((entry) =>
              renderRow(entry, 'history', () => playEntries([entry], 0)),
            )
          )}
        </div>
      )}
    </div>
  );
};
