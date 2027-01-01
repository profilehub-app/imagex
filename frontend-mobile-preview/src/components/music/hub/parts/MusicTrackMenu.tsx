/**
 * Canonical contextual menu for tracks (Plan 3 §7.1 & §10.5).
 * Renders via `MusicBottomSheet` (Action Sheet on mobile, compact Popover on desktop).
 * Strictly hides "Export file" when `song.can_export === false` (§10.5.7).
 */

import React from 'react';
import {
  ArrowDown,
  ArrowUp,
  Disc3,
  Download,
  ExternalLink,
  Heart,
  ListEnd,
  ListPlus,
  Play,
  Radio,
  RefreshCw,
  Share2,
  Trash2,
  UserRound,
  WifiOff,
} from 'lucide-react';
import type { Song } from '../../../../types/musicCatalog';
import { isNavigableArtistName } from '../../../../services/musicArtistLinks';
import { MusicBottomSheet } from './MusicBottomSheet';
import { MusicCoverMosaic } from './MusicCoverMosaic';

export interface MusicTrackMenuLabels {
  playNow: string;
  playNext: string;
  addToQueue: string;
  like: string;
  unlike: string;
  addToPlaylist: string;
  goToArtist: string;
  goToAlbum: string;
  startRadio: string;
  saveOffline: string;
  replaceOffline?: string;
  removeOffline: string;
  exportFile: string;
  share: string;
  close: string;
  dragHandle: string;
}

export interface MusicPlaylistTrackActions {
  moveUp: { label: string; run?: () => void };
  moveDown: { label: string; run?: () => void };
  remove: { label: string; run: () => void };
}

export interface MusicTrackMenuProps {
  song: Song | null;
  open: boolean;
  isLiked: boolean;
  isOffline: boolean;
  canReplaceOffline?: boolean;
  offlineOnly?: boolean;
  labels: MusicTrackMenuLabels;
  playlistActions?: MusicPlaylistTrackActions;
  onClose: () => void;
  onPlayNow: (song: Song) => void;
  onPlayNext?: (song: Song) => void;
  onAddToQueue?: (song: Song) => void;
  onToggleLike: (song: Song) => void;
  onAddToPlaylist?: (song: Song) => void;
  onGoToArtist?: (song: Song) => void;
  onGoToAlbum?: (song: Song) => void;
  onStartRadio?: (song: Song) => void;
  onSaveOffline?: (song: Song) => void;
  onReplaceOffline?: (song: Song) => void;
  onRemoveOffline?: (song: Song) => void;
  onExportFile?: (song: Song) => void;
  onShare?: (song: Song) => void;
}

export const MusicTrackMenu: React.FC<MusicTrackMenuProps> = ({
  song,
  open,
  isLiked,
  isOffline,
  canReplaceOffline = false,
  offlineOnly = false,
  labels,
  playlistActions,
  onClose,
  onPlayNow,
  onPlayNext,
  onAddToQueue,
  onToggleLike,
  onAddToPlaylist,
  onGoToArtist,
  onGoToAlbum,
  onStartRadio,
  onSaveOffline,
  onReplaceOffline,
  onRemoveOffline,
  onExportFile,
  onShare,
}) => {
  if (!song) return null;

  const artistLine = song.artists.map((a) => a.name).join(', ');
  const run = (fn?: (s: Song) => void) => {
    if (!fn) return;
    onClose();
    fn(song);
  };

  const rows: Array<{
    id: string;
    label: string;
    icon: React.ReactNode;
    onClick: () => void;
    disabled?: boolean;
    danger?: boolean;
  }> = [
    {
      id: 'play-now',
      label: labels.playNow,
      icon: <Play size={17} />,
      onClick: () => run(onPlayNow),
      disabled: !song.available,
    },
  ];

  if (onPlayNext) {
    rows.push({
      id: 'play-next',
      label: labels.playNext,
      icon: <ListEnd size={17} />,
      onClick: () => run(onPlayNext),
      disabled: !song.available,
    });
  }
  if (onAddToQueue) {
    rows.push({
      id: 'add-queue',
      label: labels.addToQueue,
      icon: <ListPlus size={17} />,
      onClick: () => run(onAddToQueue),
      disabled: !song.available,
    });
  }

  rows.push({
    id: 'like',
    label: isLiked ? labels.unlike : labels.like,
    icon: <Heart size={17} fill={isLiked ? 'currentColor' : 'none'} />,
    onClick: () => run(onToggleLike),
  });

  if (onAddToPlaylist) {
    rows.push({
      id: 'add-playlist',
      label: labels.addToPlaylist,
      icon: <ListPlus size={17} />,
      onClick: () => run(onAddToPlaylist),
    });
  }

  if (onGoToArtist && (song.artists.some((a) => a.artist || isNavigableArtistName(a.name)) || song.featuring.some((a) => a.artist || isNavigableArtistName(a.name)))) {
    rows.push({
      id: 'go-artist',
      label: labels.goToArtist,
      icon: <UserRound size={17} />,
      onClick: () => run(onGoToArtist),
    });
  }

  if (onGoToAlbum && song.album) {
    rows.push({
      id: 'go-album',
      label: labels.goToAlbum,
      icon: <Disc3 size={17} />,
      onClick: () => run(onGoToAlbum),
    });
  }

  if (onStartRadio && song.available) {
    rows.push({
      id: 'radio',
      label: labels.startRadio,
      icon: <Radio size={17} />,
      onClick: () => run(onStartRadio),
    });
  }

  if (isOffline) {
    if (canReplaceOffline && onReplaceOffline) {
      rows.push({
        id: 'replace-offline',
        label: labels.replaceOffline || 'Substituir áudio offline',
        icon: <RefreshCw size={17} />,
        onClick: () => run(onReplaceOffline),
        disabled: offlineOnly,
      });
    }
    if (onRemoveOffline) {
      rows.push({
        id: 'remove-offline',
        label: labels.removeOffline,
        icon: <Trash2 size={17} />,
        onClick: () => run(onRemoveOffline),
        danger: true,
      });
    }
  } else if (!isOffline && onSaveOffline && song.can_save_offline && song.available) {
    rows.push({
      id: 'save-offline',
      label: labels.saveOffline,
      icon: <WifiOff size={17} />,
      onClick: () => run(onSaveOffline),
    });
  }

  // §10.5.7: Hide Export when can_export === false
  if (song.can_export && onExportFile) {
    rows.push({
      id: 'export',
      label: labels.exportFile,
      icon: <Download size={17} />,
      onClick: () => run(onExportFile),
    });
  }

  if (onShare) {
    rows.push({
      id: 'share',
      label: labels.share,
      icon: <Share2 size={17} />,
      onClick: () => run(onShare),
    });
  }

  if (playlistActions) {
    rows.push(
      { id: 'playlist-up', label: playlistActions.moveUp.label, icon: <ArrowUp size={17} />,
        onClick: () => run(playlistActions.moveUp.run), disabled: !playlistActions.moveUp.run },
      { id: 'playlist-down', label: playlistActions.moveDown.label, icon: <ArrowDown size={17} />,
        onClick: () => run(playlistActions.moveDown.run), disabled: !playlistActions.moveDown.run },
      { id: 'playlist-remove', label: playlistActions.remove.label, icon: <Trash2 size={17} />,
        onClick: () => run(playlistActions.remove.run), danger: true },
    );
  }

  return (
    <MusicBottomSheet
      open={open}
      onClose={onClose}
      desktopPresentation="popover"
      desktopMaxWidth={320}
      closeLabel={labels.close}
      dragHandleLabel={labels.dragHandle}
      headerSlot={
        <div className="flex items-center gap-2.5 min-w-0">
          <MusicCoverMosaic
            covers={song.art?.path ? [song.art.path] : []}
            alt={song.title}
            sizeClass="w-10 h-10"
            roundedClass="rounded-lg"
            iconSize={16}
          />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
              {song.version_tag ? `${song.title} (${song.version_tag})` : song.title}
            </p>
            <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">
              {artistLine || <ExternalLink size={12} />}
            </p>
          </div>
        </div>
      }
    >
      <div className="space-y-0.5 py-1" role="menu">
        {rows.map((row) => (
          <button
            key={row.id}
            type="button"
            role="menuitem"
            disabled={row.disabled}
            onClick={row.onClick}
            className={`w-full min-h-[48px] sm:min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-sm font-medium text-left transition-colors disabled:opacity-45 ${
              row.danger
                ? 'text-rose-400 hover:bg-rose-500/10'
                : 'text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]'
            }`}
          >
            <span className="shrink-0 opacity-85">{row.icon}</span>
            <span className="truncate">{row.label}</span>
          </button>
        ))}
      </div>
    </MusicBottomSheet>
  );
};
