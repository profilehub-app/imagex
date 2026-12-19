import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { X, ChevronLeft, ChevronRight, Loader2 } from 'lucide-react';
import {
  TimelineLightboxState,
  buildTimelineStreamUrl,
  isTimelineGifStreamUrl,
  unwrapProxiedVideoUrl,
  upgradePhotoUrlFast,
} from './timelineModel';
import { resolvePhotoOriginal } from '../../../services/profileHubApi';
import { resolveApiUrl } from '../../../services/apiBase';
import { useProfileTimelineStore } from '../../../store/useProfileTimelineStore';
import { useAppStore } from '../../../store/useAppStore';
import { AppDialog } from '../../common/AppDialog';
import { PHOTO_SWIPE } from './photoSwipeGesture';
import { getOpenAnimationClass, getSwitchAnimationClass, getSpeedClass } from '../../../services/motionConfig';
import { UniversalVideoPlayer } from '../../video-player/ui/UniversalVideoPlayer';
import { usePinchZoom } from '../../common/usePinchZoom';
import {
  SPRING_PRESETS,
  SpringController,
  VelocityTracker,
  decideDragCommit,
  isEdgeBackZone,
  rubberBand,
  shouldYieldToNestedGesture,
} from '../../../services/motionGestures';
import { triggerHaptic } from '../../../services/haptics';
import { registerOverlayBack } from '../../../services/overlayBackStack';

export function buildProxyImageUrl(targetUrl: string, refererUrl?: string): string {
  return resolveApiUrl(`/api/proxy-image?url=${encodeURIComponent(targetUrl)}&referer=${encodeURIComponent(refererUrl || targetUrl)}`);
}

export function resolveLightboxDisplaySrc(
  currentImage: string,
  refererUrl?: string,
  requiresProxy?: boolean
): string {
  if (!currentImage) return '';
  if (requiresProxy && currentImage.startsWith('http')) {
    return buildProxyImageUrl(currentImage, refererUrl);
  }
  return currentImage;
}

export function getNextLightboxErrorSrc(
  currentImage: string,
  fallbackThumb: string,
  refererUrl: string,
  state: { proxied?: string; fallbackThumb?: string }
): { kind: 'proxy' | 'thumb' | 'thumb-proxy' | 'none'; src: string } {
  if (!state.proxied && currentImage.startsWith('http')) {
    return {
      kind: 'proxy',
      src: buildProxyImageUrl(currentImage, refererUrl),
    };
  }
  if (!state.fallbackThumb && fallbackThumb && fallbackThumb !== currentImage) {
    return {
      kind: 'thumb',
      src: fallbackThumb,
    };
  }
  if (fallbackThumb && !state.fallbackThumb?.includes('proxied') && fallbackThumb.startsWith('http')) {
    return {
      kind: 'thumb-proxy',
      src: buildProxyImageUrl(fallbackThumb, refererUrl),
    };
  }
  return { kind: 'none', src: '' };
}

export const PhotoLightboxPaginationBar: React.FC<{
  title?: string;
  albumPage?: number;
  albumTotalPages?: number;
  albumHasMore?: boolean;
  isLoadingMoreAlbumPages?: boolean;
  isEn: boolean;
  onLoadNext: () => void;
}> = ({
  title,
  albumPage = 1,
  albumTotalPages = 1,
  albumHasMore = false,
  isLoadingMoreAlbumPages = false,
  isEn,
  onLoadNext,
}) => {
  if (!title && !albumHasMore) return null;
  return (
    <div
      className="absolute bottom-4 inset-x-0 mx-auto max-w-xl text-center px-4 flex flex-col sm:flex-row items-center justify-center gap-2 z-10"
      onClick={(e) => e.stopPropagation()}
    >
      {title && (
        <p className="text-xs text-gray-300 bg-black/70 px-4 py-2 rounded-full border border-white/10 backdrop-blur-md line-clamp-1 inline-block">
          {title}
        </p>
      )}
      {albumHasMore && (
        <button
          type="button"
          data-lightbox-load-next-page="true"
          disabled={Boolean(isLoadingMoreAlbumPages)}
          onClick={onLoadNext}
          className="min-h-11 inline-flex items-center gap-2 rounded-full bg-[var(--tl-accent)] hover:bg-[var(--tl-accent-hover)] disabled:opacity-60 px-4 py-2 text-xs font-bold text-[var(--tl-accent-contrast)] shadow-lg transition-colors"
        >
          {isLoadingMoreAlbumPages && (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          )}
          <span>
            {typeof albumTotalPages === 'number' && albumTotalPages > 1
              ? (isEn
                  ? `Load Page ${(albumPage || 1) + 1} / ${albumTotalPages}`
                  : `Carregar página ${(albumPage || 1) + 1} de ${albumTotalPages}`)
              : (isEn ? 'Load Next Thread Page' : 'Carregar próxima página')}
          </span>
        </button>
      )}
    </div>
  );
};

interface PhotoLightboxModalProps {
  lightbox: TimelineLightboxState;
  onClose: () => void;
  onNext: () => void;
  onPrev: () => void;
}

export const PhotoLightboxModal: React.FC<PhotoLightboxModalProps> = ({
  lightbox,
  onClose,
  onNext,
  onPrev,
}) => {
  const isEn = useAppStore((state) => state.settings?.language === 'en-US');
  const disabledMotion = useAppStore((state) => state.settings.disableAllAnimations);
  const openAnimation = useAppStore((state) => state.settings.lightboxOpenAnimation);
  const switchAnimation = useAppStore((state) => state.settings.imageSwitchAnimation);
  const animationSpeed = useAppStore((state) => state.settings.animationSpeed);
  const updateLightboxItemResolution = useProfileTimelineStore(
    (state) => state.updateLightboxItemResolution
  );
  const loadNextAlbumPage = useProfileTimelineStore(
    (state) => state.loadNextAlbumPage
  );
  const [isResolvingHd, setIsResolvingHd] = useState(false);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!lightbox.isOpen) return;
      if (e.target instanceof HTMLVideoElement || lightbox.images.length <= 1) return;
      if (e.key === 'ArrowRight') { e.preventDefault(); onNext(); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); onPrev(); }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [lightbox.isOpen, lightbox.images.length, onNext, onPrev]);

  const currentIndex = lightbox.currentIndex;
  const currentImage = lightbox.images[currentIndex] || '';
  const currentItem = lightbox.items?.[currentIndex];
  const unwrappedLower = (unwrapProxiedVideoUrl(currentImage).innerUrl || currentImage)
    .split('?')[0]
    .split('#')[0]
    .toLowerCase();
  const isVideoClip =
    isTimelineGifStreamUrl(currentImage) ||
    currentImage.toLowerCase().includes('/api/profile-hub/gif-stream?url=') ||
    /\.(?:mp4|webm|mov|m4v|m3u8)$/.test(unwrappedLower);
  const photoRef = useRef<HTMLImageElement>(null);
  const previousMotion = useRef<{ album: string; key: string; opening: boolean } | null>(null);
  const motionAlbum = lightbox.albumUrl || '';
  // Resolution updates replace the URL, but do not navigate to another photo.
  const motionKey = JSON.stringify([motionAlbum, currentIndex, currentItem?.id, currentItem?.pageUrl]);
  const hasPhoto = Boolean(currentImage) && !isVideoClip;

  useLayoutEffect(() => {
    if (!lightbox.isOpen) {
      previousMotion.current = null;
      return;
    }
    const photo = photoRef.current;
    if (!hasPhoto || !photo) return;
    const previous = previousMotion.current;
    const opening = !previous || previous.album !== motionAlbum
      || (previous.key === motionKey && previous.opening);
    previousMotion.current = { album: motionAlbum, key: motionKey, opening };
    const animationClass = opening
      ? getOpenAnimationClass(openAnimation, disabledMotion)
      : getSwitchAnimationClass(switchAnimation, disabledMotion);
    const speedClass = getSpeedClass(animationSpeed);
    photo.classList.add(animationClass, speedClass);
    // Removing the class cancels the CSS animation on navigation/close/unmount.
    return () => photo.classList.remove(animationClass, speedClass);
  }, [lightbox.isOpen, hasPhoto, motionAlbum, motionKey, openAnimation, switchAnimation, animationSpeed, disabledMotion]);

  const gestureContext = JSON.stringify([
    lightbox.isOpen, lightbox.albumUrl, lightbox.title, currentIndex, currentImage,
    currentItem?.id, currentItem?.sourcePage, currentItem?.pageUrl, lightbox.images.length,
  ]);
  const latestGestureContext = useRef(gestureContext);
  latestGestureContext.current = gestureContext;
  const suppressClickUntil = useRef(0);
  const backdropRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const pullPagePillRef = useRef<HTMLDivElement>(null);
  const pullPageLabelRef = useRef<HTMLSpanElement>(null);
  const pinchZoom = usePinchZoom({
    enabled: lightbox.isOpen && hasPhoto,
    containerRef: stageRef,
    targetRef: photoRef,
    resetKey: motionKey,
  });

  const onNextRef = useRef(onNext);
  onNextRef.current = onNext;
  const onPrevRef = useRef(onPrev);
  onPrevRef.current = onPrev;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const loadNextRef = useRef(loadNextAlbumPage);
  loadNextRef.current = loadNextAlbumPage;
  const lbRef = useRef(lightbox);
  lbRef.current = lightbox;
  const isEnRef = useRef(isEn);
  isEnRef.current = isEn;
  const armedPullPageRef = useRef(false);

  const resetSwipe = () => {
    // Handled by continuous 120Hz gesture effect.
  };

  useEffect(() => {
    if (!lightbox.isOpen) return;
    return registerOverlayBack(() => {
      onCloseRef.current();
      return true;
    });
  }, [lightbox.isOpen]);

  // Continuous 120Hz finite-bounds carousel + vertical drag-to-close + pull-to-load-next-page.
  useEffect(() => {
    if (!lightbox.isOpen) return;
    const stage = stageRef.current;
    const backdrop = backdropRef.current;
    if (!stage || !backdrop) return;

    const applyTransform = (x: number, y: number) => {
      const h = Math.max(320, window.innerHeight || 720);
      const progressY = Math.min(1, Math.max(0, y / (h * 0.6)));
      const scale = 1 - progressY * 0.24;
      stage.style.transform =
        x === 0 && y === 0
          ? ''
          : `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
      backdrop.style.opacity = String(Math.max(0, 1 - progressY * 0.92));

      const pill = pullPagePillRef.current;
      const lbl = pullPageLabelRef.current;
      const cur = lbRef.current;
      const atLast = cur.images.length > 0 && cur.currentIndex >= cur.images.length - 1;
      if (pill && lbl && atLast && cur.albumHasMore && x < -12) {
        const armed = armedPullPageRef.current;
        pill.style.opacity = String(Math.min(1, (-x - 12) / 22));
        lbl.textContent = cur.isLoadingMoreAlbumPages
          ? (isEnRef.current ? 'Loading...' : 'Carregando...')
          : armed
            ? (isEnRef.current
                ? `Release for page ${(cur.albumPage || 1) + 1}`
                : `Solte para página ${(cur.albumPage || 1) + 1}`)
            : (isEnRef.current
                ? `Pull for page ${(cur.albumPage || 1) + 1}`
                : `Puxe para página ${(cur.albumPage || 1) + 1}`);
      } else if (pill) {
        pill.style.opacity = '0';
      }
    };

    let curX = 0;
    let curY = 0;
    const xSpring = new SpringController(0, (x) => {
      curX = x;
      applyTransform(curX, curY);
    });
    const ySpring = new SpringController(0, (y) => {
      curY = y;
      applyTransform(curX, curY);
    });
    const vxTracker = new VelocityTracker(100, 80);
    const vyTracker = new VelocityTracker(100, 80);

    let touchId: number | null = null;
    let startX = 0;
    let startY = 0;
    let axis: 'none' | 'x' | 'y' | 'rejected' = 'none';
    let armedPullPage = false;
    let rawDx = 0;
    let rawDy = 0;

    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) {
        touchId = null;
        axis = 'none';
        xSpring.animateTo(0, { config: SPRING_PRESETS.carousel });
        ySpring.animateTo(0, { config: SPRING_PRESETS.sheet });
        return;
      }
      if (pinchZoom.getScale() > 1.02 || pinchZoom.isInteracting()) return;
      if (shouldYieldToNestedGesture(e.target, stage)) return;
      const t = e.touches[0];
      if (isEdgeBackZone(t.clientX)) return;
      if (xSpring.isAnimating()) xSpring.stop();
      if (ySpring.isAnimating()) ySpring.stop();
      touchId = t.identifier;
      startX = t.clientX;
      startY = t.clientY;
      axis = 'none';
      armedPullPage = false;
      rawDx = 0;
      rawDy = 0;
      vxTracker.reset();
      vyTracker.reset();
      vxTracker.add(t.clientX, e.timeStamp);
      vyTracker.add(t.clientY, e.timeStamp);
    };

    const onMove = (e: TouchEvent) => {
      if (touchId === null || e.touches.length !== 1 || pinchZoom.getScale() > 1.02) {
        if (touchId !== null) {
          touchId = null;
          axis = 'none';
          armedPullPage = false;
          armedPullPageRef.current = false;
          xSpring.animateTo(0, { config: SPRING_PRESETS.carousel });
          ySpring.animateTo(0, { config: SPRING_PRESETS.sheet });
        }
        return;
      }
      const t = e.touches[0];
      if (t.identifier !== touchId) return;
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;

      if (axis === 'none') {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
        if (Math.abs(dx) >= Math.abs(dy) * 1.2) {
          axis = 'x';
          suppressClickUntil.current = performance.now() + PHOTO_SWIPE.syntheticClickWindow;
        } else if (dy > 0 && dy > Math.abs(dx) * 1.15) {
          axis = 'y';
          suppressClickUntil.current = performance.now() + PHOTO_SWIPE.syntheticClickWindow;
        } else {
          axis = 'rejected';
          return;
        }
      }
      if (axis === 'rejected') return;

      rawDx = dx;
      rawDy = dy;
      const cur = lbRef.current;
      const atFirst = cur.currentIndex <= 0;
      const atLast = cur.currentIndex >= cur.images.length - 1;

      if (axis === 'x') {
        vxTracker.add(t.clientX, e.timeStamp);
        const hittingEdge = (dx > 0 && atFirst) || (dx < 0 && atLast);
        const dampedX = hittingEdge
          ? rubberBand(dx, atLast && cur.albumHasMore ? 110 : 72, 0.52)
          : dx;
        xSpring.set(dampedX);
        if (atLast && cur.albumHasMore && !cur.isLoadingMoreAlbumPages) {
          const nextArmed = -dx >= 96;
          if (nextArmed && !armedPullPage) triggerHaptic('tick');
          armedPullPage = nextArmed;
          armedPullPageRef.current = nextArmed;
        } else {
          armedPullPageRef.current = false;
        }
      } else if (axis === 'y') {
        vyTracker.add(t.clientY, e.timeStamp);
        const dampedY = dy < 0 ? rubberBand(dy, 52, 0.35) : dy;
        ySpring.set(dampedY);
      }
    };

    const finish = (ts: number, cancelled: boolean) => {
      if (touchId === null) return;
      const activeAxis = axis;
      const dx = rawDx;
      const dy = rawDy;
      const vx = cancelled ? 0 : vxTracker.getVelocity(ts);
      const vy = cancelled ? 0 : vyTracker.getVelocity(ts);
      const shouldLoadPage = !cancelled && armedPullPage;
      touchId = null;
      axis = 'none';
      armedPullPage = false;
      armedPullPageRef.current = false;

      if (activeAxis === 'none') {
        if (Math.abs(curX) > 1) xSpring.animateTo(0, { config: SPRING_PRESETS.carousel });
        if (Math.abs(curY) > 1) ySpring.animateTo(0, { config: SPRING_PRESETS.sheet });
        return;
      }

      if (activeAxis === 'x') {
        const cur = lbRef.current;
        const atFirst = cur.currentIndex <= 0;
        const atLast = cur.currentIndex >= cur.images.length - 1;
        const width = Math.max(240, stage.clientWidth || window.innerWidth || 360);
        const distThreshold = Math.min(110, Math.max(48, width * 0.2));

        if (shouldLoadPage && atLast && cur.albumHasMore && !cur.isLoadingMoreAlbumPages) {
          triggerHaptic('confirm');
          xSpring.animateTo(0, { velocity: vx, config: SPRING_PRESETS.carousel });
          void loadNextRef.current();
          return;
        }

        const goNext = !cancelled && !atLast && decideDragCommit({
          distancePx: Math.max(0, -dx),
          velocityPxPerMs: Math.max(0, -vx),
          distanceThresholdPx: distThreshold,
          flickDistancePx: 30,
          flickVelocityPxPerMs: 0.45,
        });
        const goPrev = !cancelled && !atFirst && decideDragCommit({
          distancePx: Math.max(0, dx),
          velocityPxPerMs: Math.max(0, vx),
          distanceThresholdPx: distThreshold,
          flickDistancePx: 30,
          flickVelocityPxPerMs: 0.45,
        });

        xSpring.animateTo(0, { velocity: vx, config: SPRING_PRESETS.carousel });
        if (goNext) {
          triggerHaptic('tick');
          onNextRef.current();
        } else if (goPrev) {
          triggerHaptic('tick');
          onPrevRef.current();
        }
      } else if (activeAxis === 'y') {
        const h = Math.max(320, window.innerHeight || 720);
        const shouldClose = !cancelled && decideDragCommit({
          distancePx: Math.max(0, dy),
          velocityPxPerMs: Math.max(0, vy),
          distanceThresholdPx: Math.min(160, h * 0.2),
          flickDistancePx: 32,
          flickVelocityPxPerMs: 0.45,
        });
        if (shouldClose) {
          triggerHaptic('gesture_end');
          ySpring.animateTo(h, {
            velocity: vy,
            config: SPRING_PRESETS.sheet,
            onRest: () => onCloseRef.current(),
          });
        } else {
          ySpring.animateTo(0, { velocity: vy, config: SPRING_PRESETS.sheet });
        }
      }
    };

    const onEnd = (e: TouchEvent) => finish(e.timeStamp, false);
    const onCancel = (e: TouchEvent) => finish(e.timeStamp, true);

    stage.addEventListener('touchstart', onStart, { passive: true });
    stage.addEventListener('touchmove', onMove, { passive: true });
    stage.addEventListener('touchend', onEnd, { passive: true });
    stage.addEventListener('touchcancel', onCancel, { passive: true });

    return () => {
      xSpring.stop();
      ySpring.stop();
      stage.style.transform = '';
      backdrop.style.opacity = '1';
      stage.removeEventListener('touchstart', onStart);
      stage.removeEventListener('touchmove', onMove);
      stage.removeEventListener('touchend', onEnd);
      stage.removeEventListener('touchcancel', onCancel);
    };
  }, [lightbox.isOpen]);

  const startSwipe = () => {};
  const moveSwipe = () => {};
  const endSwipe = () => {};

  // Dynamically resolve full-resolution original image via /api/profile-hub/resolve-photo
  useEffect(() => {
    if (!lightbox.isOpen || !currentImage) {
      setIsResolvingHd(false);
      return;
    }

    const cleanLower = currentImage.split('?')[0].toLowerCase();
    const isAnimClip =
      isVideoClip ||
      cleanLower.endsWith('.gif') ||
      currentItem?.isAnimated;

    if (isAnimClip || currentItem?.isResolvedOriginal) {
      setIsResolvingHd(false);
      return;
    }

    const controller = new AbortController();
    const pageUrl = currentItem?.pageUrl || '';
    const sourcePage = currentItem?.sourcePage || lightbox.albumUrl || '';
    const thumbUrl = currentItem?.thumbnailUrl || currentImage;

    setIsResolvingHd(true);
    resolvePhotoOriginal(
      {
        photoId: currentItem?.id,
        pageUrl,
        thumbnailUrl: thumbUrl,
        sourcePage,
      },
      controller.signal,
      'high'
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        const active = useProfileTimelineStore.getState().lightbox;
        if (!active.isOpen || active.currentIndex !== currentIndex || active.images[currentIndex] !== currentImage || active.albumUrl !== lightbox.albumUrl) return;
        setIsResolvingHd(false);
        if (res.success && res.original_url) {
          const finalUrl = upgradePhotoUrlFast(res.original_url);
          updateLightboxItemResolution(currentIndex, {
            url: finalUrl,
            width: res.width || undefined,
            height: res.height || undefined,
            fileSizeBytes: res.file_size || undefined,
            format: res.format || undefined,
            requiresProxy: Boolean(res.requires_proxy),
          });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setIsResolvingHd(false);
        }
      });

    // Prefetch adjacent images at low priority
    if (lightbox.images.length > 1) {
      const nextIdx = (currentIndex + 1) % lightbox.images.length;
      const prevIdx = (currentIndex - 1 + lightbox.images.length) % lightbox.images.length;
      for (const adjIdx of [nextIdx, prevIdx]) {
        const adjItem = lightbox.items?.[adjIdx];
        const adjUrl = lightbox.images[adjIdx];
        if (adjUrl && !adjItem?.isResolvedOriginal) {
          void resolvePhotoOriginal(
            {
              photoId: adjItem?.id,
              pageUrl: adjItem?.pageUrl,
              thumbnailUrl: adjItem?.thumbnailUrl || adjUrl,
              sourcePage: adjItem?.sourcePage || lightbox.albumUrl,
            },
            undefined,
            'low'
          );
        }
      }
    }

    return () => controller.abort();
  }, [
    lightbox.isOpen,
    currentIndex,
    currentImage,
    currentItem?.id,
    currentItem?.pageUrl,
    currentItem?.sourcePage,
    currentItem?.thumbnailUrl,
    currentItem?.isResolvedOriginal,
    currentItem?.isAnimated,
    lightbox.albumUrl,
    lightbox.images.length,
    lightbox.items,
    updateLightboxItemResolution,
  ]);

  if (!lightbox.isOpen) return null;

  const refererUrl = currentItem?.sourcePage || currentItem?.pageUrl || lightbox.albumUrl || '';

  return (
    <AppDialog
      titleId="timeline-photo-lightbox-title"
      onClose={onClose}
      className="media-stage-dark fixed inset-0 m-0 h-[100dvh] w-screen max-h-none max-w-none border-0 bg-transparent p-0 text-white"
    >
    <div
      data-modal="photo-lightbox"
      className="fixed inset-0 z-50 flex items-center justify-center"
      onClick={onClose}
      onTouchStartCapture={(event) => {
        // A fresh deliberate tap may close/use controls immediately after a swipe.
        if (event.touches.length === 1) suppressClickUntil.current = 0;
      }}
      onPointerDownCapture={(event) => {
        if (event.pointerType === 'mouse') suppressClickUntil.current = 0;
      }}
      onClickCapture={(event) => {
        if (event.detail !== 0 && performance.now() < suppressClickUntil.current) {
          suppressClickUntil.current = 0;
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      <h2 id="timeline-photo-lightbox-title" className="sr-only">{lightbox.title || (isEn ? 'Photo Lightbox' : 'Visualizador de Fotos')}</h2>
      <div
        ref={backdropRef}
        aria-hidden="true"
        className="fixed inset-0 bg-black/95 z-0"
      />
      <div
        ref={pullPagePillRef}
        aria-hidden="true"
        style={{ opacity: 0 }}
        className="fixed right-3 top-1/2 -translate-y-1/2 z-20 rounded-full bg-black/80 border border-white/20 px-3 py-1.5 text-[11px] font-bold text-white shadow-xl pointer-events-none"
      >
        <span ref={pullPageLabelRef} />
      </div>
      {/* Botão Fechar */}
      <button
        autoFocus
        onClick={event => { event.stopPropagation(); onClose(); }}
        className="absolute top-4 right-4 z-10 p-2.5 rounded-full bg-black/60 hover:bg-white/20 text-white transition-colors border border-white/10 focus:outline-none focus:ring-2 focus:ring-[var(--tl-accent-hover)]"
        title={isEn ? 'Close' : 'Fechar'}
      >
        <X className="w-5 h-5" />
      </button>

      {/* Indicador de Posição e Resolução Original */}
      <div className="absolute top-4 left-4 z-10 px-3 py-1 rounded-full bg-black/60 border border-white/10 text-white font-mono text-xs flex items-center gap-2">
        <span data-lightbox-counter className="font-semibold">
          {lightbox.images.length ? lightbox.currentIndex + 1 : 0} / {lightbox.images.length}
        </span>
        {typeof lightbox.albumTotalPages === 'number' && lightbox.albumTotalPages > 1 && (
          <>
            <span className="text-gray-500">•</span>
            <span className="text-[10px] text-emerald-400 font-mono" data-lightbox-page-indicator>
              Pg {lightbox.albumPage || 1}/{lightbox.albumTotalPages}
            </span>
          </>
        )}
        {currentItem?.width && currentItem?.height ? (
          <>
            <span className="text-gray-500">•</span>
            <span className="text-[10px] text-[var(--tl-accent-text)] font-mono" data-lightbox-resolution>
              {currentItem.width}×{currentItem.height}
            </span>
          </>
        ) : null}
        {(lightbox.isLoadingAlbum || isResolvingHd) && (
          <Loader2 className="w-3.5 h-3.5 text-[var(--tl-accent-text)] animate-spin" />
        )}
      </div>

      {/* Navegação Anterior (finite bounds) */}
      {lightbox.images.length > 1 && lightbox.currentIndex > 0 && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            onPrev();
          }}
          className="absolute left-3 top-1/2 -translate-y-1/2 z-10 p-2.5 rounded-full bg-black/60 hover:bg-white/20 text-white transition-all border border-white/10 hover:scale-110 active:scale-95"
          aria-label={isEn ? 'Previous photo' : 'Foto anterior'}
          title={isEn ? 'Previous photo' : 'Foto anterior'}
        >
          <ChevronLeft className="w-6 h-6" />
        </button>
      )}

      {/* Imagem ou GIF/WebM Central */}
      <div
        ref={stageRef}
        className="relative z-10 max-w-4xl max-h-[85vh] p-2 flex items-center justify-center"
        style={{
          touchAction: isVideoClip ? 'pan-y' : 'none',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {!currentImage ? (
          <div role="status" className="flex flex-col items-center gap-3 p-4 text-center text-gray-300">
            {lightbox.isLoadingAlbum && <Loader2 className="w-8 h-8 text-[var(--tl-accent-text)] animate-spin motion-reduce:animate-none" />}
            <p className="text-sm">{lightbox.isLoadingAlbum
              ? (isEn ? 'Loading album photos...' : 'Carregando fotos do álbum...')
              : (isEn ? 'No photos are available for this album.' : 'Nenhuma foto está disponível para este álbum.')}</p>
          </div>
        ) : isVideoClip ? (
          <UniversalVideoPlayer
            key={currentImage}
            density="compact"
            autoPlayOnActive
            initialMuted
            source={{
              id: currentImage,
              title: lightbox.title,
              streamUrl: buildTimelineStreamUrl(currentImage, refererUrl),
              sourceUrl: refererUrl || currentImage,
            }}
            className="max-w-full max-h-[80vh] w-full aspect-video object-contain rounded-lg shadow-2xl animate-in zoom-in-95 duration-200 border-0"
          />
        ) : (
          <img
            ref={photoRef}
            key={`${motionKey}:${currentImage}`}
            src={resolveLightboxDisplaySrc(currentImage, refererUrl, currentItem?.requiresProxy)}
            alt={lightbox.title || `${isEn ? 'Photo' : 'Foto'} ${lightbox.currentIndex + 1}`}
            referrerPolicy="no-referrer"
            {...{ fetchpriority: 'high' }}
            className="max-w-full max-h-[80vh] object-contain rounded-lg shadow-2xl motion-reduce:!animate-none"
            onError={(e) => {
              const imgEl = e.currentTarget as HTMLImageElement;
              const fallbackThumb = currentItem?.thumbnailUrl || '';
              if (currentItem?.requiresProxy && !imgEl.dataset.proxied) {
                imgEl.dataset.proxied = '1';
              }
              const nextStep = getNextLightboxErrorSrc(
                currentImage,
                fallbackThumb,
                refererUrl,
                {
                  proxied: imgEl.dataset.proxied,
                  fallbackThumb: imgEl.dataset.fallbackThumb,
                }
              );
              if (nextStep.kind === 'proxy') {
                imgEl.dataset.proxied = '1';
                imgEl.src = nextStep.src;
              } else if (nextStep.kind === 'thumb') {
                imgEl.dataset.fallbackThumb = '1';
                imgEl.src = nextStep.src;
              } else if (nextStep.kind === 'thumb-proxy') {
                imgEl.dataset.fallbackThumb = 'proxied';
                imgEl.src = nextStep.src;
              }
            }}
          />
        )}
      </div>

      {/* Navegação Próximo (finite bounds) */}
      {lightbox.images.length > 1 && lightbox.currentIndex < lightbox.images.length - 1 && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            onNext();
          }}
          className="absolute right-3 top-1/2 -translate-y-1/2 z-10 p-2.5 rounded-full bg-black/60 hover:bg-white/20 text-white transition-all border border-white/10 hover:scale-110 active:scale-95"
          aria-label={isEn ? 'Next photo' : 'Próxima foto'}
          title={isEn ? 'Next photo' : 'Próxima foto'}
        >
          <ChevronRight className="w-6 h-6" />
        </button>
      )}

      {/* Título Inferior e Paginação Multi-Página */}
      <PhotoLightboxPaginationBar
        title={lightbox.title}
        albumPage={lightbox.albumPage}
        albumTotalPages={lightbox.albumTotalPages}
        albumHasMore={lightbox.albumHasMore}
        isLoadingMoreAlbumPages={lightbox.isLoadingMoreAlbumPages}
        isEn={isEn}
        onLoadNext={() => void loadNextAlbumPage()}
      />
    </div>
    </AppDialog>
  );
};
