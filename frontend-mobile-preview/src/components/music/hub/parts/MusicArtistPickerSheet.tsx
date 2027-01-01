/**
 * Adaptive top-layer Artist Picker sheet/dialog for multi-artist tracks.
 *
 * Reuses `MusicBottomSheet` (native `<dialog>` top-layer, 120Hz swipe-to-dismiss,
 * `SPRING_PRESETS.sheet`, `overlayBackStack`, and `Escape` isolation above `MusicNowPlaying`).
 */

import React from 'react';
import { ChevronRight, UserRound } from 'lucide-react';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { translations } from '../../../../i18n/translations';
import {
  findSavedArtistForCredit,
  navigateToMusicArtist,
  type ArtistCreditItem,
} from '../../../../services/musicArtistLinks';
import type { MusicRouteState } from '../../../../types/musicHub';
import { MusicBottomSheet } from './MusicBottomSheet';
import { MusicSafeImage } from './MusicSafeImage';

export interface MusicArtistPickerSheetProps {
  artists: ArtistCreditItem[] | null;
  onClose: () => void;
  defaultProvider?: string;
  closeOverlays?: boolean;
  onBeforeNavigate?: () => void;
  onNavigateArtist?: (credit: ArtistCreditItem) => void;
  onNavigate?: (route: MusicRouteState) => void;
}

export const MusicArtistPickerSheet: React.FC<MusicArtistPickerSheetProps> = ({
  artists,
  onClose,
  defaultProvider = 'youtube_music',
  closeOverlays = true,
  onBeforeNavigate,
  onNavigateArtist,
  onNavigate,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const savedArtists = useMusicStore((s) => s.savedArtists);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const pt = t.player;

  const list = artists ?? [];
  const open = list.length > 0;

  const handleSelect = (credit: ArtistCreditItem) => {
    // Close top-layer dialog BEFORE closing MusicNowPlaying / navigating.
    onClose();
    if (onNavigateArtist) {
      onNavigateArtist(credit);
      return;
    }
    navigateToMusicArtist(credit, {
      savedArtists,
      defaultProvider,
      closeOverlays,
      onBeforeNavigate,
      onNavigate,
    });
  };

  return (
    <MusicBottomSheet
      open={open}
      onClose={onClose}
      title={pt.chooseArtistTitle}
      desktopPresentation="dialog"
      desktopMaxWidth={360}
      closeLabel={t.close}
      dragHandleLabel={t.sheet.dragHandle}
    >
      <div className="space-y-1 py-1" role="list">
        {list.map((credit, idx) => {
          const saved = findSavedArtistForCredit(savedArtists, credit, defaultProvider);
          const roleLabel = credit.role === 'featuring' ? pt.roleFeaturing : pt.roleMainArtist;
          return (
            <button
              key={`${credit.role}:${credit.artist?.provider ?? 'name'}:${credit.artist?.id ?? credit.name}:${idx}`}
              type="button"
              role="listitem"
              onClick={() => handleSelect(credit)}
              aria-label={pt.goToArtistNamed.replace('{artist}', credit.name)}
              className="w-full min-h-[48px] px-2.5 py-2 rounded-xl flex items-center gap-3 text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--music-accent-strong)] transition-colors"
            >
              <div className="w-10 h-10 rounded-full overflow-hidden shrink-0 bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-border,rgba(148,163,184,0.16))] flex items-center justify-center">
                <MusicSafeImage
                  src={saved?.art?.path ?? null}
                  alt={credit.name}
                  className="w-full h-full object-cover"
                  fallback={
                    <UserRound size={18} className="text-[var(--tl-text-secondary,#94a3b8)]" aria-hidden="true" />
                  }
                />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold leading-normal truncate">{credit.name}</p>
                <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] leading-normal truncate">
                  {roleLabel}
                </p>
              </div>
              <ChevronRight size={16} className="shrink-0 text-[var(--tl-text-secondary,#94a3b8)]" aria-hidden="true" />
            </button>
          );
        })}
      </div>
    </MusicBottomSheet>
  );
};
