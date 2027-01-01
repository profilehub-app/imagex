/**
 * Clickable artist credit links shared across Now Playing, Queue, Dock, Lyrics, Context & TrackList.
 *
 * - Single artist: always navigates directly on tap/click.
 * - Multiple artists in `inline` mode (Desktop Dock, Now Playing hero, "About the artist"):
 *   renders individual inline `<button>`s separated by non-clickable `, ` and ` feat. `.
 * - Multiple artists in `compact-row` mode (Queue, Related, TrackList):
 *   - Desktop fine pointer (>= 640px): individual inline `<button>`s.
 *   - Mobile / touch (< 640px or coarse pointer): single button covering text width that opens
 *     `MusicArtistPickerSheet` (`>= 48px` rows — zero fat-finger mis-taps!).
 * - Zero nested `<button>`s: callers MUST place this outside row play `<button>` elements.
 */

import React, { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicStore } from '../../../../store/useMusicStore';
import { translations } from '../../../../i18n/translations';
import {
  navigateToMusicArtist,
  type ArtistCreditItem,
} from '../../../../services/musicArtistLinks';
import type { MusicRouteState } from '../../../../types/musicHub';

function useCompactTouchMode(): boolean {
  const [compact, setCompact] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return (
      window.innerWidth < 640 ||
      Boolean(window.matchMedia?.('(pointer: coarse)')?.matches)
    );
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const pointerMq = window.matchMedia?.('(pointer: coarse)');
    const sync = () => {
      setCompact(window.innerWidth < 640 || Boolean(pointerMq?.matches));
    };
    window.addEventListener('resize', sync);
    pointerMq?.addEventListener?.('change', sync);
    return () => {
      window.removeEventListener('resize', sync);
      pointerMq?.removeEventListener?.('change', sync);
    };
  }, []);

  return compact;
}

export interface MusicArtistLinksProps {
  credits: readonly ArtistCreditItem[];
  fallbackText?: string;
  mode?: 'inline' | 'compact-row';
  hitSize?: 'hero' | 'dock' | 'row';
  disabled?: boolean;
  defaultProvider?: string;
  closeOverlays?: boolean;
  className?: string;
  linkClassName?: string;
  trailingSuffix?: React.ReactNode;
  showCompactPickerChevron?: boolean;
  onOpenPicker?: (credits: ArtistCreditItem[]) => void;
  onBeforeNavigate?: () => void;
  onNavigateArtist?: (credit: ArtistCreditItem) => void;
  onNavigate?: (route: MusicRouteState) => void;
}

export const MusicArtistLinks: React.FC<MusicArtistLinksProps> = ({
  credits,
  fallbackText = '',
  mode = 'compact-row',
  hitSize = 'row',
  disabled = false,
  defaultProvider = 'youtube_music',
  closeOverlays = true,
  className = '',
  linkClassName = '',
  trailingSuffix,
  showCompactPickerChevron = true,
  onOpenPicker,
  onBeforeNavigate,
  onNavigateArtist,
  onNavigate,
}) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const savedArtists = useMusicStore((s) => s.savedArtists);
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const pt = t.player;
  const isCompactTouch = useCompactTouchMode();

  const mainCredits = credits.filter((c) => c.role === 'main');
  const featCredits = credits.filter((c) => c.role === 'featuring');
  const orderedCredits = [...mainCredits, ...featCredits];

  const handleOpenCredit = (credit: ArtistCreditItem, e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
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

  if (disabled || orderedCredits.length === 0) {
    const label =
      fallbackText ||
      [
        mainCredits.map((c) => c.name).join(', '),
        featCredits.length > 0 ? `feat. ${featCredits.map((c) => c.name).join(', ')}` : '',
      ]
        .filter(Boolean)
        .join(' ');
    return (
      <span className={`block truncate leading-normal ${className}`.trim()}>
        {label}
        {trailingSuffix}
      </span>
    );
  }

  const heroHitClasses =
    hitSize === 'hero'
      ? orderedCredits.length === 1
        ? 'min-h-[44px] sm:min-h-0 -my-2 sm:my-0 py-2 sm:py-0 inline-flex items-center'
        : 'min-h-[36px] sm:min-h-0 -my-1.5 sm:my-0 py-1.5 sm:py-0 inline-flex items-center'
      : '';

  // Single artist: direct click/tap everywhere (both desktop & mobile).
  if (orderedCredits.length === 1) {
    const only = orderedCredits[0];
    return (
      <div className={`min-w-0 flex items-center truncate ${className}`.trim()}>
        <button
          type="button"
          onClick={(e) => handleOpenCredit(only, e)}
          aria-label={pt.goToArtistNamed.replace('{artist}', only.name)}
          title={pt.goToArtistNamed.replace('{artist}', only.name)}
          className={`music-artist-link w-fit max-w-full truncate text-left leading-normal ${heroHitClasses} ${linkClassName}`.trim()}
        >
          {only.name}
        </button>
        {trailingSuffix}
      </div>
    );
  }

  // Multiple artists on compact mobile/touch rows: open Artist Picker BottomSheet (zero mis-taps!).
  if (mode === 'compact-row' && isCompactTouch && onOpenPicker) {
    const combinedLabel = [
      mainCredits.map((c) => c.name).join(', '),
      featCredits.length > 0 ? `feat. ${featCredits.map((c) => c.name).join(', ')}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    return (
      <div className={`min-w-0 flex items-center truncate ${className}`.trim()}>
        <button
          type="button"
          aria-haspopup="dialog"
          aria-label={`${pt.chooseArtistTitle}: ${combinedLabel}`}
          title={`${pt.chooseArtistTitle}: ${combinedLabel}`}
          onClick={(e) => {
            e.stopPropagation();
            onOpenPicker(orderedCredits);
          }}
          className={`music-artist-link w-fit max-w-full inline-flex items-center gap-0.5 text-left leading-normal ${linkClassName}`.trim()}
        >
          <span className="truncate">{combinedLabel}</span>
          {showCompactPickerChevron && (
            <ChevronRight size={12} className="shrink-0 opacity-65" aria-hidden="true" />
          )}
        </button>
        {trailingSuffix}
      </div>
    );
  }

  // Multiple artists inline (Desktop everywhere, plus Now Playing spacious Hero).
  const isHeroWrap = hitSize === 'hero';
  return (
    <div
      className={`min-w-0 ${
        isHeroWrap ? 'flex flex-wrap items-center gap-y-0.5' : 'flex items-center truncate'
      } ${className}`.trim()}
    >
      <span className={isHeroWrap ? 'inline-flex flex-wrap items-center' : 'inline-flex items-center min-w-0 truncate'}>
        {mainCredits.map((credit, idx) => (
          <React.Fragment key={`m:${credit.artist?.provider ?? 'n'}:${credit.artist?.id ?? credit.name}:${idx}`}>
            {idx > 0 && (
              <span aria-hidden="true" className="shrink-0 whitespace-pre">
                {', '}
              </span>
            )}
            <button
              type="button"
              onClick={(e) => handleOpenCredit(credit, e)}
              aria-label={pt.goToArtistNamed.replace('{artist}', credit.name)}
              title={pt.goToArtistNamed.replace('{artist}', credit.name)}
              className={`music-artist-link text-left leading-normal ${
                isHeroWrap ? heroHitClasses : 'shrink-0'
              } ${linkClassName}`.trim()}
            >
              {credit.name}
            </button>
          </React.Fragment>
        ))}
        {featCredits.length > 0 && (
          <>
            <span aria-hidden="true" className="shrink-0 whitespace-pre">
              {mainCredits.length > 0 ? ' feat. ' : 'feat. '}
            </span>
            {featCredits.map((credit, idx) => (
              <React.Fragment key={`f:${credit.artist?.provider ?? 'n'}:${credit.artist?.id ?? credit.name}:${idx}`}>
                {idx > 0 && (
                  <span aria-hidden="true" className="shrink-0 whitespace-pre">
                    {', '}
                  </span>
                )}
                <button
                  type="button"
                  onClick={(e) => handleOpenCredit(credit, e)}
                  aria-label={pt.goToArtistNamed.replace('{artist}', credit.name)}
                  title={pt.goToArtistNamed.replace('{artist}', credit.name)}
                  className={`music-artist-link text-left leading-normal ${
                    isHeroWrap ? heroHitClasses : 'shrink-0'
                  } ${linkClassName}`.trim()}
                >
                  {credit.name}
                </button>
              </React.Fragment>
            ))}
          </>
        )}
      </span>
      {trailingSuffix}
    </div>
  );
};
