/**
 * Full-Width Horizontal Hero (Desktop 232px / Mobile 192px centered) with
 * continuous atmospheric gradient (`extractDominantColors` + `extractSpatialDualColors`)
 * and Sticky Compact Header (56px) on scroll (Plan 3 §2.2, §3.4, §5.5).
 */

import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Pause, Play } from 'lucide-react';
import { extractDominantColors, extractSpatialDualColors } from '../../../../services/colorExtractor';
import { getCoverBlobRevision, resolveCoverUri, subscribeCoverBlobCache } from '../../../../services/musicCoverBlobCache';
import { MusicCoverMosaic } from './MusicCoverMosaic';
import { MusicSafeImage } from './MusicSafeImage';

export interface MusicHeroProps {
  eyebrow: string;
  title: string;
  subtitle?: React.ReactNode;
  metaLine?: React.ReactNode;
  covers: string[];
  primaryCoverCount?: number;
  circularArt?: boolean;
  bannerUrl?: string | null;
  playLabel?: string;
  pauseLabel?: string;
  isPlaying?: boolean;
  backLabel?: string;
  onPlay?: () => void;
  onBack?: () => void;
  onAtmosphericColor?: (hex: string | null) => void;
  actions?: React.ReactNode;
}

interface CompactMusicHeader {
  slot: HTMLElement;
  collection: boolean;
}

export const MusicHero: React.FC<MusicHeroProps> = ({
  eyebrow,
  title,
  subtitle,
  metaLine,
  covers,
  primaryCoverCount = 0,
  circularArt = false,
  bannerUrl = null,
  playLabel = 'Play',
  pauseLabel = 'Pause',
  isPlaying = false,
  backLabel = 'Back',
  onPlay,
  onBack,
  onAtmosphericColor,
  actions,
}) => {
  const heroRef = useRef<HTMLElement | null>(null);
  const [compactHeader, setCompactHeader] = useState<CompactMusicHeader | null>(null);
  const [atmoCenter, setAtmoCenter] = useState<string | null>(null);
  const [atmoLateral, setAtmoLateral] = useState<string | null>(null);

  const primaryArtUrl = bannerUrl || covers[0] || null;
  const getArtRevision = () => getCoverBlobRevision(primaryArtUrl);
  const artRevision = useSyncExternalStore(subscribeCoverBlobCache, getArtRevision, getArtRevision);

  // Safe atmospheric extraction (§2.2): only apply when extractDominantColors returns real samples
  useEffect(() => {
    let active = true;
    if (!primaryArtUrl) {
      setAtmoCenter(null);
      setAtmoLateral(null);
      onAtmosphericColor?.(null);
      return;
    }
    void (async () => {
      try {
        const imageUrl = await resolveCoverUri(primaryArtUrl);
        if (!active) return;
        const samples = imageUrl ? await extractDominantColors(imageUrl) : null;
        if (!active) return;
        if (!samples || samples.length === 0) {
          setAtmoCenter(null);
          setAtmoLateral(null);
          onAtmosphericColor?.(null);
          return;
        }
        const dual = await extractSpatialDualColors(imageUrl!);
        if (!active) return;
        setAtmoCenter(dual.center);
        setAtmoLateral(dual.lateral);
        onAtmosphericColor?.(dual.center);
      } catch {
        if (!active) return;
        setAtmoCenter(null);
        setAtmoLateral(null);
        onAtmosphericColor?.(null);
      }
    })();
    return () => {
      active = false;
    };
  }, [primaryArtUrl, artRevision, onAtmosphericColor]);

  useLayoutEffect(() => {
    const hero = heroRef.current;
    const canvas = hero?.closest('.music-hub-canvas');
    const desktopSlot = canvas?.parentElement?.querySelector<HTMLElement>(':scope > .music-compact-header-slot');
    if (!hero || !canvas || !desktopSlot) return;

    const navbar = canvas.querySelector<HTMLElement>('[data-music-collection-navbar]');
    const collectionSlot = navbar?.querySelector<HTMLElement>('.music-collection-navbar-slot');

    let frame = 0;
    let previousSlot: HTMLElement | null | undefined;
    const update = () => {
      frame = 0;
      const mobileNavbar = navbar?.offsetHeight && collectionSlot ? navbar : null;
      const top = mobileNavbar
        ? mobileNavbar.getBoundingClientRect().bottom
        : canvas.getBoundingClientRect().top + canvas.clientTop;
      const destination = mobileNavbar ? collectionSlot : desktopSlot;
      const slot = hero.getBoundingClientRect().bottom <= top ? destination ?? null : null;
      if (slot !== previousSlot) {
        previousSlot = slot;
        setCompactHeader(slot ? { slot, collection: Boolean(mobileNavbar) } : null);
      }
    };
    const scheduleUpdate = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };

    update();
    canvas.addEventListener('scroll', scheduleUpdate, { passive: true });
    window.addEventListener('resize', scheduleUpdate);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleUpdate);
    observer?.observe(hero);
    observer?.observe(canvas);
    if (navbar) observer?.observe(navbar);
    return () => {
      cancelAnimationFrame(frame);
      canvas.removeEventListener('scroll', scheduleUpdate);
      window.removeEventListener('resize', scheduleUpdate);
      observer?.disconnect();
    };
  }, []);

  const heroGradient = atmoCenter
    ? `linear-gradient(180deg, ${atmoCenter}55 0%, ${atmoLateral || atmoCenter}18 65%, transparent 100%)`
    : 'linear-gradient(180deg, var(--tl-accent-soft, rgba(56,189,248,0.14)) 0%, transparent 100%)';

  const playButton = onPlay && (
    <button
      type="button"
      onClick={onPlay}
      aria-label={isPlaying ? pauseLabel : playLabel}
      aria-pressed={isPlaying}
      className={compactHeader?.collection
        ? 'music-btn-3d music-collection-navbar-button music-collection-navbar-play w-11 h-11'
        : 'music-btn-3d w-9 h-9 shrink-0'}
    >
      <span className="music-btn-shell is-primary rounded-full bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)]">
        <span className="music-btn-face-3d">
          <span className="music-btn-icon-upright">
            <span className="music-morph-box w-4 h-4">
              <span className="music-morph-layer" data-on={String(!isPlaying)}>
                <Play size={16} fill="currentColor" className="ml-0.5" />
              </span>
              <span className="music-morph-layer is-ccw" data-on={String(isPlaying)}>
                <Pause size={16} fill="currentColor" />
              </span>
            </span>
          </span>
        </span>
      </span>
    </button>
  );

  return (
    <>
      {/* Full-Width Atmospheric Hero (overflow-hidden isolated to backdrop so hero dropdowns never clip!) */}
      <section
        ref={heroRef}
        data-music-wave-host="hero"
        className="music-collection-hero relative -mx-3 sm:-mx-6 -mt-3 sm:-mt-5 px-4 sm:px-6 pt-5 pb-6 rounded-t-2xl"
      >
        <div
          aria-hidden="true"
          className="music-collection-hero-backdrop absolute inset-0 rounded-t-2xl overflow-hidden pointer-events-none select-none"
          style={{ '--music-collection-hero-source': heroGradient } as React.CSSProperties}
        >
          {bannerUrl && (
            <MusicSafeImage
              src={bannerUrl}
              alt=""
              fallbackKind="none"
              className="absolute inset-0 w-full h-full object-cover opacity-25 pointer-events-none select-none"
            />
          )}
        </div>

        <div className="music-collection-hero-body relative z-10 flex flex-col sm:flex-row items-center sm:items-end gap-5">
          <div
            className={`music-collection-hero-art w-[180px] sm:w-[216px] lg:w-[232px] shrink-0 shadow-2xl ${
              circularArt ? 'rounded-full' : 'rounded-xl'
            }`}
          >
            <MusicCoverMosaic
              covers={covers}
              primaryCoverCount={primaryCoverCount}
              alt={title}
              sizeClass="w-full aspect-square"
              roundedClass={circularArt ? 'rounded-full' : 'rounded-xl'}
              iconSize={48}
            />
          </div>

          <div className="music-collection-hero-copy flex-1 min-w-0 w-full text-center sm:text-left space-y-2">
            <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-secondary,#cbd5e1)]">
              {eyebrow}
            </p>
            <h1 className="text-2xl sm:text-4xl lg:text-5xl font-extrabold tracking-tight text-[var(--tl-text-primary,#f1f5f9)] leading-[1.08] break-words">
              {title}
            </h1>
            {subtitle && (
              <div className="music-collection-hero-subtitle text-sm font-medium text-[var(--tl-text-secondary,#cbd5e1)] line-clamp-3 max-w-2xl">
                {subtitle}
              </div>
            )}
            {metaLine && (
              <div className="music-collection-hero-meta text-xs font-medium text-[var(--tl-text-secondary,#94a3b8)] flex flex-wrap items-center justify-center sm:justify-start gap-x-2 gap-y-1">
                {metaLine}
              </div>
            )}
          </div>
        </div>

        {actions && (
          <div className="relative z-10 mt-5 flex flex-wrap items-center justify-between gap-3">
            {actions}
          </div>
        )}
      </section>

      {compactHeader && createPortal(
        compactHeader.collection ? (
          <>
            <span data-music-collection-title className="music-collection-navbar-title truncate">
              {title}
            </span>
            {playButton}
          </>
        ) : (
          <div
            data-music-compact-header
            className="music-compact-header flex items-center gap-3 border-b border-[var(--tl-border,rgba(148,163,184,0.16))]"
            style={{
              backgroundImage: atmoCenter
                ? `linear-gradient(90deg, ${atmoCenter}44, transparent 70%)`
                : undefined,
            }}
          >
            {onBack && (
              <button
                type="button"
                onClick={onBack}
                aria-label={backLabel}
                className="music-tier1 w-9 h-9 rounded-full inline-flex items-center justify-center text-[var(--tl-text-primary,#f1f5f9)] hover:bg-white/10 shrink-0"
              >
                <ArrowLeft size={18} />
              </button>
            )}
            {playButton}
            <span className="text-sm sm:text-base font-bold text-[var(--tl-text-primary,#f1f5f9)] truncate">
              {title}
            </span>
          </div>
        ),
        compactHeader.slot,
      )}
    </>
  );
};
