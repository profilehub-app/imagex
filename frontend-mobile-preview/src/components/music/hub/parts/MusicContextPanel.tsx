/**
 * Desktop Right Context Panel ("Tocando Agora", 288px — Phase 8 / U4 — Plan 3 §6).
 *
 * Strictly factual cards (zero invented monthly listeners or fake bios):
 * 1. Header: clickable origin link (`Tocando de: [Nome]`) + Close (`×`)
 * 2. Square 1:1 cover + Title/Artist + Like button
 * 3. "Sobre o artista": factual artist name + up to 3 confirmed releases + Follow toggle
 * 4. "Créditos": verified main & featuring credits
 * 5. "A seguir": next track preview (44px cover) + "Abrir fila" button
 */

import { MusicLikeButton } from './MusicActionButton';
import { MusicSafeImage } from './MusicSafeImage';
import { MusicArtistLinks } from './MusicArtistLinks';
import {
  buildArtistRouteFromCredit,
  findSavedArtistForCredit,
  navigateToMusicArtist,
  resolveEntryArtistCredits,
} from '../../../../services/musicArtistLinks';
import { selectIsMusicLockedBySafeMode, useContentSafetyStore } from '../../../../store/useContentSafetyStore';
import React, { useMemo } from 'react';
import { Check, Disc3, ListMusic, Plus, UserRound, X } from 'lucide-react';
import type { MusicRouteState } from '../../../../types/musicHub';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicPlayerStore } from '../../../../store/useMusicPlayerStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { translations } from '../../../../i18n/translations';
import {
  resolveReleaseCoverCandidates,
  toIdbCoverUri,
} from '../../../../services/musicCoverArt';

export interface MusicContextPanelProps {
  onNavigate: (next: MusicRouteState) => void;
  onClose: () => void;
  onOpenQueue: () => void;
}

export const MusicContextPanel: React.FC<MusicContextPanelProps> = ({
  onNavigate,
  onClose,
  onOpenQueue,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const pt = t.player;

  const currentEntry = useMusicPlayerStore((s) => s.currentEntry);
  const contextSource = useMusicPlayerStore((s) => s.contextSource);
  const userQueue = useMusicPlayerStore((s) => s.userQueue);
  const contextQueue = useMusicPlayerStore((s) => s.contextQueue);

  const recordings = useMusicStore((s) => s.recordings);
  const releases = useMusicStore((s) => s.releases);
  const likedTracks = useMusicStore((s) => s.likedTracks);
  const offlineIndex = useMusicStore((s) => s.offlineIndex);
  const savedAlbums = useMusicStore((s) => s.savedAlbums);
  const listeningHistory = useMusicStore((s) => s.listeningHistory);
  const savedArtists = useMusicStore((s) => s.savedArtists);
  const toggleLike = useMusicStore((s) => s.toggleLike);
  const toggleFollowArtist = useMusicStore((s) => s.toggleFollowArtist);
  const safeModeLocked = useContentSafetyStore(selectIsMusicLockedBySafeMode);

  const rec = currentEntry?.recording_id ? recordings[currentEntry.recording_id] : null;
  const resolvedEntryCredits = useMemo(
    () => resolveEntryArtistCredits(currentEntry, recordings, savedArtists),
    [currentEntry, recordings, savedArtists],
  );
  const primaryArtistCredit = resolvedEntryCredits.main[0] || resolvedEntryCredits.all[0] || null;
  const primaryArtistName = primaryArtistCredit?.name || '';

  const artistReleases = useMemo(() => {
    if (!primaryArtistName) return [];
    const low = primaryArtistName.toLowerCase();
    return Object.values(releases)
      .filter((r) => r.album_artist.toLowerCase().includes(low))
      .slice(0, 3);
  }, [releases, primaryArtistName]);

  if (!currentEntry) {
    return (
      <div className="p-4 flex flex-col items-center justify-center h-full text-center gap-2 text-xs text-[var(--tl-text-secondary,#94a3b8)]">
        <Disc3 size={28} />
        <p>{pt.nowPlayingHeading}</p>
      </div>
    );
  }

  const recId = currentEntry.recording_id;
  const isLiked = Boolean(recId && likedTracks[recId]);
  const savedArtist = primaryArtistCredit
    ? findSavedArtistForCredit(savedArtists, primaryArtistCredit)
    : undefined;
  const artistKey =
    savedArtist?.artist_key ||
    (primaryArtistCredit?.artist
      ? `${primaryArtistCredit.artist.provider}:${primaryArtistCredit.artist.id}`
      : primaryArtistName
        ? `device:${primaryArtistName}`
        : '');
  const isFollowing = Boolean(savedArtist || (artistKey && savedArtists[artistKey]));
  const nextUp = userQueue[0] || contextQueue[0] || null;
  const nextUpCredits = nextUp
    ? resolveEntryArtistCredits(nextUp, recordings, savedArtists).all
    : [];
  const contextArtistDisabled = safeModeLocked || currentEntry.kind !== 'song';

  const handleOpenOrigin = () => {
    if (!contextSource) return;
    if (contextSource.kind === 'album') {
      onNavigate({
        screen: 'album',
        scope: contextSource.scope,
        provider: contextSource.ref?.provider,
        id: contextSource.id,
      });
    } else if (contextSource.kind === 'playlist') {
      onNavigate({
        screen: 'playlist',
        scope: contextSource.scope,
        provider: contextSource.ref?.provider,
        id: contextSource.id,
      });
    } else if (contextSource.kind === 'artist') {
      onNavigate({
        screen: 'artist',
        scope: contextSource.scope,
        provider: contextSource.ref?.provider,
        id: contextSource.id,
      });
    } else if (contextSource.kind === 'liked') {
      onNavigate({ screen: 'library', tab: 'liked' });
    }
  };

  return (
    <div className="h-full flex flex-col overflow-hidden">
      {/* 1. Header */}
      <div className="px-3.5 py-3 border-b border-[var(--tl-border,rgba(148,163,184,0.14))] flex items-center justify-between gap-2 shrink-0">
        <button
          type="button"
          onClick={handleOpenOrigin}
          className="min-w-0 text-left hover:underline"
        >
          <p className="text-[10px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
            {pt.playingFrom}
          </p>
          <p className="text-xs font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
            {contextSource?.title || currentEntry.album_title || t.appName}
          </p>
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label={t.close}
          className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] shrink-0"
        >
          <X size={16} />
        </button>
      </div>

      {/* Scrollable Context Cards */}
      <div className="flex-1 min-h-0 overflow-y-auto p-3.5 space-y-4">
        {/* 2. Square 1:1 Cover + Title + Like */}
        <div className="space-y-2.5">
          <div className="w-full aspect-square rounded-xl overflow-hidden bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border,rgba(148,163,184,0.16))] flex items-center justify-center">
            <MusicSafeImage
              src={currentEntry.art?.path ? currentEntry.art.path : null}
              fallbackSrc={toIdbCoverUri(currentEntry.cover_blob_key)}
              alt={currentEntry.title}
              className="w-full h-full object-cover"
              fallback={(
                <Disc3 size={48} className="text-[var(--tl-text-secondary,#94a3b8)]" />
              )}
            />
          </div>
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-extrabold text-[var(--tl-text-primary,#f1f5f9)] leading-snug">
                {currentEntry.version_tag
                  ? `${currentEntry.title} (${currentEntry.version_tag})`
                  : currentEntry.title}
              </p>
              <MusicArtistLinks
                credits={resolvedEntryCredits.all}
                fallbackText={currentEntry.artist_display}
                mode="inline"
                disabled={contextArtistDisabled}
                className="text-xs text-[var(--tl-text-secondary,#94a3b8)]"
                closeOverlays={false}
                onNavigate={onNavigate}
              />
            </div>
            {recId && currentEntry.kind === 'song' && (
              <MusicLikeButton
                onClick={() => {
                  if (rec) void toggleLike(rec, currentEntry.release_id);
                }}
                aria-pressed={isLiked}
                aria-label={isLiked ? t.discovery.menu.unlike : t.discovery.menu.like}
                iconSize={18}
                className="w-11 h-11"
                shellClassName={isLiked ? 'text-rose-400' : 'text-[var(--tl-text-secondary,#94a3b8)]'}
              />
            )}
          </div>
        </div>

        {/* 3. Factual "Sobre o artista" Card (Zero Fabricated Metrics or Bios) */}
        {primaryArtistName && (
          <section className="rounded-xl p-3 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.6))] border border-[var(--tl-border,rgba(148,163,184,0.14))] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
                {pt.aboutArtistCard}
              </h3>
              <button
                type="button"
                onClick={() =>
                  void toggleFollowArtist({
                    artist_key: artistKey,
                    ref: primaryArtistCredit?.artist ?? savedArtist?.ref ?? null,
                    name: primaryArtistName,
                    art: savedArtist?.art ?? null,
                    notify_releases: savedArtist?.notify_releases ?? false,
                    followed_at: savedArtist?.followed_at ?? Date.now(),
                  })
                }
                aria-pressed={isFollowing}
                className={`px-2.5 py-1 rounded-full text-[11px] font-bold inline-flex items-center gap-1 border ${
                  isFollowing
                    ? 'border-[var(--tl-accent-border,rgba(56,189,248,0.45))] text-[var(--music-accent-strong)] bg-[var(--tl-accent-soft,rgba(56,189,248,0.15))]'
                    : 'border-[var(--tl-border-strong,rgba(148,163,184,0.28))] text-[var(--tl-text-primary,#f1f5f9)]'
                }`}
              >
                {isFollowing ? <Check size={12} /> : <Plus size={12} />}
                {isFollowing ? t.discovery.following : t.discovery.follow}
              </button>
            </div>

            <div className="flex items-center gap-2.5">
              <div className="w-10 h-10 rounded-full overflow-hidden bg-[var(--tl-bg,#0b0f19)] flex items-center justify-center shrink-0">
                <MusicSafeImage
                  src={savedArtist?.art?.path ?? null}
                  alt={primaryArtistName}
                  className="w-full h-full object-cover"
                  fallback={<UserRound size={18} className="text-[var(--tl-text-secondary,#94a3b8)]" />}
                />
              </div>
              <div className="min-w-0">
                {primaryArtistCredit && !contextArtistDisabled ? (
                  <button
                    type="button"
                    onClick={() => {
                      const target = buildArtistRouteFromCredit(primaryArtistCredit, { savedArtists });
                      if (target) {
                        navigateToMusicArtist(primaryArtistCredit, {
                          savedArtists,
                          closeOverlays: false,
                          onNavigate,
                        });
                      }
                    }}
                    aria-label={pt.goToArtistNamed.replace('{artist}', primaryArtistName)}
                    className="music-artist-link block max-w-full text-left text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate leading-normal"
                  >
                    {primaryArtistName}
                  </button>
                ) : (
                  <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                    {primaryArtistName}
                  </p>
                )}
                <p className="text-[11px] text-[var(--tl-text-secondary,#94a3b8)]">
                  {artistReleases.length > 0
                    ? pt.confirmedReleasesCount.replace('{count}', String(artistReleases.length))
                    : t.discovery.kindLabels.artist}
                </p>
              </div>
            </div>

            {artistReleases.length > 0 && (
              <div className="space-y-1.5 pt-1">
                {artistReleases.map((rel) => {
                  const [primaryCover, fallbackCover] = resolveReleaseCoverCandidates(rel, {
                    savedAlbums,
                    recordings,
                    offlineIndex,
                    listeningHistory,
                  });
                  return (
                  <button
                    key={rel.release_id}
                    type="button"
                    onClick={() => onNavigate({ screen: 'album', scope: 'device', id: rel.release_id })}
                    className="w-full flex items-center gap-2 p-1 rounded-lg hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] text-left"
                  >
                    <div className="w-8 h-8 rounded overflow-hidden bg-[var(--tl-bg,#0b0f19)] shrink-0 flex items-center justify-center">
                      <MusicSafeImage
                        src={primaryCover ?? null}
                        fallbackSrc={fallbackCover ?? null}
                        alt={rel.album_title}
                        className="w-full h-full object-cover"
                        fallback={(
                          <Disc3 size={14} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                        )}
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                        {rel.album_title}
                      </p>
                      {rel.release_year && (
                        <p className="text-[10px] font-mono text-[var(--tl-text-secondary,#94a3b8)]">
                          {rel.release_year}
                        </p>
                      )}
                    </div>
                  </button>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* 4. Credits Card */}
        <section className="rounded-xl p-3 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.6))] border border-[var(--tl-border,rgba(148,163,184,0.14))] space-y-2">
          <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
            {pt.creditsCard}
          </h3>
          <div className="space-y-1.5 text-xs">
            {(resolvedEntryCredits.main.length > 0 ? resolvedEntryCredits.main : resolvedEntryCredits.all).map((credit) => (
              <div key={`main:${credit.name}`} className="flex items-center justify-between gap-2">
                {contextArtistDisabled ? (
                  <span className="font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">{credit.name}</span>
                ) : (
                  <button
                    type="button"
                    onClick={() =>
                      navigateToMusicArtist(credit, {
                        savedArtists,
                        closeOverlays: false,
                        onNavigate,
                      })
                    }
                    aria-label={pt.goToArtistNamed.replace('{artist}', credit.name)}
                    className="music-artist-link text-left font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate leading-normal"
                  >
                    {credit.name}
                  </button>
                )}
                <span className="text-[11px] text-[var(--tl-text-secondary,#94a3b8)] shrink-0">
                  {pt.roleMainArtist}
                </span>
              </div>
            ))}
            {resolvedEntryCredits.featuring.map((credit) => (
              <div key={`feat:${credit.name}`} className="flex items-center justify-between gap-2">
                {contextArtistDisabled ? (
                  <span className="font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate">{credit.name}</span>
                ) : (
                  <button
                    type="button"
                    onClick={() =>
                      navigateToMusicArtist(credit, {
                        savedArtists,
                        closeOverlays: false,
                        onNavigate,
                      })
                    }
                    aria-label={pt.goToArtistNamed.replace('{artist}', credit.name)}
                    className="music-artist-link text-left font-semibold text-[var(--tl-text-primary,#f1f5f9)] truncate leading-normal"
                  >
                    {credit.name}
                  </button>
                )}
                <span className="text-[11px] text-[var(--tl-text-secondary,#94a3b8)] shrink-0">
                  {pt.roleFeaturing}
                </span>
              </div>
            ))}
          </div>
        </section>

        {/* 5. Up Next Card */}
        <section className="rounded-xl p-3 bg-[var(--tl-surface-elevated,rgba(30,41,59,0.6))] border border-[var(--tl-border,rgba(148,163,184,0.14))] space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#94a3b8)]">
              {pt.upNextCard}
            </h3>
            <button
              type="button"
              onClick={onOpenQueue}
              className="text-xs font-bold text-[var(--music-accent-strong)] hover:underline inline-flex items-center gap-1"
            >
              <ListMusic size={12} />
              {pt.openQueue}
            </button>
          </div>

          {nextUp ? (
            <div className="flex items-center gap-2.5">
              <div className="w-11 h-11 rounded-lg overflow-hidden bg-[var(--tl-bg,#0b0f19)] shrink-0 flex items-center justify-center">
                <MusicSafeImage
                  src={nextUp.art?.path ? nextUp.art.path : null}
                  fallbackSrc={toIdbCoverUri(nextUp.cover_blob_key)}
                  alt={nextUp.title}
                  className="w-full h-full object-cover"
                  fallback={(
                    <Disc3 size={18} className="text-[var(--tl-text-secondary,#94a3b8)]" />
                  )}
                />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-xs font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
                  {nextUp.title}
                </p>
                <MusicArtistLinks
                  credits={nextUpCredits}
                  fallbackText={nextUp.artist_display}
                  mode="inline"
                  disabled={safeModeLocked || nextUp.kind !== 'song'}
                  className="text-[11px] text-[var(--tl-text-secondary,#94a3b8)]"
                  closeOverlays={false}
                  onNavigate={onNavigate}
                />
              </div>
            </div>
          ) : (
            <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)]">{pt.emptyQueueHint}</p>
          )}
        </section>
      </div>
    </div>
  );
};
