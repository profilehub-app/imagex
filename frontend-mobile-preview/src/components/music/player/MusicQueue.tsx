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
import { MusicTrackSwipeRow } from '../hub/parts/MusicTrackSwipeRow';
import { MusicArtistLinks } from '../hub/parts/MusicArtistLinks';
import { MusicArtistPickerSheet } from '../hub/parts/MusicArtistPickerSheet';
import {
  resolveEntryArtistCredits,
  type ArtistCreditItem,
} from '../../../services/musicArtistLinks';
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
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../../store/useContentSafetyStore';
import { translations } from '../../../i18n/translations';
import { MusicQueueCover } from '../hub/parts/MusicTrackCover';
import { useMusicPlayerCover } from '../../../hooks/useMusicEditionCover';
import { useMusicVirtualList } from '../../../hooks/useMusicVirtualList';
import { collectQueueEntriesForPlaylist } from '../../../services/musicQueueRecording';
import { formatMusicClock } from './MusicTransport';

export interface MusicQueueProps {
  onShowUndoToast?: (message: string, onUndo: () => void) => void;
  onSavedPlaylist?: (playlistId: string) => void;
}

function QueueRows({ entries, render }: {
  entries: MusicQueueEntry[];
  render: (entry: MusicQueueEntry) => React.ReactElement;
}) {
  const list = React.useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const getItemKey = React.useCallback((index: number) => entries[index].entry_id, [entries]);
  const pinnedKeys = React.useMemo(() => focus ? new Set([focus]) : undefined, [focus]);
  const enabled = entries.length > 80;
  const virtual = useMusicVirtualList({
    enabled, count: entries.length, estimateSize: 60, dynamicHeight: enabled, pinnedKeys,
    getItemKey, scrollElementRef: list, scrollAncestor: '[data-music-player-scroll]',
  });
  if (!enabled) return <>{entries.map(render)}</>;
  return (
    <div ref={list} className="relative" style={{ height: virtual.totalSize }}>
      {virtual.virtualItems.map(item => (
        <div key={item.key} ref={el => virtual.measureElement(item.index, el)}
          className="absolute inset-x-0 top-0 pb-1" style={{ transform: `translateY(${item.start}px)` }}
          onFocus={() => setFocus(item.key)} onBlur={() => setFocus(null)}>
          {render(entries[item.index])}
        </div>
      ))}
    </div>
  );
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
  const progress = useMusicPlayerStore(s => s.progressiveContext);
  const incomplete = Boolean(progress && progress.state !== 'complete');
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
  const recordings = useMusicStore((s) => s.recordings);
  const savedArtists = useMusicStore((s) => s.savedArtists);
  const safeModeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);

  const [tab, setTab] = useState<'queue' | 'history'>('queue');
  const [savingPlaylist, setSavingPlaylist] = useState(false);
  const [pickerArtists, setPickerArtists] = useState<ArtistCreditItem[] | null>(null);

  React.useEffect(() => {
    if (safeModeLocked) setPickerArtists(null);
  }, [safeModeLocked]);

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

  const savingPlaylistRef = React.useRef(false);
  const handleSaveQueueAsPlaylist = async () => {
    if (savingPlaylist || savingPlaylistRef.current || incomplete) return;
    if (selectIsMusicLockedBySafeMode(useContentSafetyStore.getState())) return;
    const { recordingsToUpsert, orderedRefs } = collectQueueEntriesForPlaylist({
      currentEntry,
      userQueue,
      contextQueue,
      autoplayQueue,
    });
    if (orderedRefs.length === 0) return;
    savingPlaylistRef.current = true;
    setSavingPlaylist(true);
    try {
      const name = contextSource?.title
        ? `${qt.queuePlaylistPrefix}: ${contextSource.title}`.slice(0, 120)
        : qt.queuePlaylistDefault;
      const pl = await useMusicStore.getState().createPlaylistWithTracks(
        name,
        '',
        recordingsToUpsert,
        orderedRefs,
      );
      onSavedPlaylist?.(pl.playlist_id);
    } finally {
      savingPlaylistRef.current = false;
      setSavingPlaylist(false);
    }
  };

  const renderRow = (
    entry: MusicQueueEntry,
    layer: 'user' | 'context' | 'autoplay' | 'history',
    onClick: () => void,
  ) => {
    const rowTitle = entry.version_tag ? `${entry.title} (${entry.version_tag})` : entry.title;
    const entryCredits = resolveEntryArtistCredits(entry, recordings, savedArtists).all;
    return (
      <MusicTrackSwipeRow
        key={entry.entry_id}
        disabled={layer === 'history'}
        leftActionKind="remove"
        onSwipeLeft={layer !== 'history' ? () => handleRemoveItem(layer, entry) : undefined}
      >
        <div
          className="flex items-center gap-2.5 px-2.5 py-2 rounded-xl hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] group transition-colors"
        >
          <div className="flex-1 min-w-0 flex items-center gap-2.5">
            <button
              type="button"
              onClick={onClick}
              aria-label={rowTitle}
              className="w-10 h-10 rounded-lg overflow-hidden shrink-0 bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center"
            >
              <MusicQueueCover entry={entry} />
            </button>
            <div className="min-w-0 flex-1">
              <button
                type="button"
                onClick={onClick}
                className="block w-full text-left text-sm font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate leading-normal"
              >
                {rowTitle}
              </button>
              <MusicArtistLinks
                credits={entryCredits}
                fallbackText={entry.artist_display}
                mode="compact-row"
                disabled={safeModeLocked || entry.kind !== 'song'}
                className="text-xs text-[var(--tl-text-secondary,#94a3b8)]"
                trailingSuffix={
                  entry.added_by_name ? (
                    <span className="shrink-0 whitespace-pre">
                      {` · ${entry.added_by_name}`}
                    </span>
                  ) : undefined
                }
                onOpenPicker={setPickerArtists}
              />
            </div>
            {entry.duration_ms ? (
              <button
                type="button"
                onClick={onClick}
                aria-label={rowTitle}
                className="text-xs font-mono tabular-nums text-[var(--tl-text-secondary,#94a3b8)] shrink-0"
              >
                {formatMusicClock(entry.duration_ms / 1000)}
              </button>
            ) : null}
          </div>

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
      </MusicTrackSwipeRow>
    );
  };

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
            disabled={savingPlaylist || incomplete}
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
                  <MusicArtistLinks
                    credits={resolveEntryArtistCredits(currentEntry, recordings, savedArtists).all}
                    fallbackText={currentEntry.artist_display}
                    mode="compact-row"
                    disabled={safeModeLocked || currentEntry.kind !== 'song'}
                    className="text-xs text-[var(--tl-text-secondary,#94a3b8)]"
                    onOpenPicker={setPickerArtists}
                  />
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
              <QueueRows entries={userQueue} render={entry =>
                renderRow(entry, 'user', () => jumpToQueueEntry('user', entry.entry_id))} />
            </section>
          )}

          {/* Layer 2: contextQueue ("Próximas de: [Origem]") */}
          {(contextQueue.length > 0 || incomplete) && (
            <section className="space-y-1">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)] px-2 truncate">
                {contextSource?.title
                  ? qt.layerContextFrom.replace('{source}', contextSource.title)
                  : qt.layerContextDefault}
              </h3>
              {incomplete && (
                <div role="status" className="flex items-center gap-2 px-2 text-xs text-[var(--tl-text-secondary)]">
                  <span>{progress?.state === 'loading' ? qt.queueLoading : progress?.retry ? qt.queueIncomplete : qt.queueReopen}</span>
                  {progress?.state === 'error' && progress.retry && (
                    <button type="button" onClick={() => void progress.retry?.()}
                      className="music-tier1 inline-flex h-11 shrink-0 items-center justify-center px-2 font-semibold leading-tight text-[var(--tl-accent-text)]">
                      {t.retry}
                    </button>
                  )}
                </div>
              )}
              <QueueRows entries={contextQueue} render={entry =>
                renderRow(entry, 'context', () => jumpToQueueEntry('context', entry.entry_id))} />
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

      <MusicArtistPickerSheet
        artists={safeModeLocked ? null : pickerArtists}
        onClose={() => setPickerArtists(null)}
      />
    </div>
  );
};
