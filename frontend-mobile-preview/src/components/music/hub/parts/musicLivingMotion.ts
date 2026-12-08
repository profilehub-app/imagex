/**
 * IMAGEX "Híbrida Viva" Motion & Selective Sound helpers for the Music Hub.
 * Strictly honors AGENTS.md §4 & §5:
 * - Respects prefers-reduced-motion and global settings.disableAllAnimations.
 * - Auto-mutes UI sounds whenever the Music Player is actively playing audio.
 * - Provides real unscaled Domino Width Push + Wavefront-Synced Contagious Waves
 *   on the outer `.music-slot-wrap` layer (zero conflict with 22° press or hover).
 */

import { soundEffects } from '../../../../services/soundEffects';
import { useAppStore } from '../../../../store/useAppStore';
import { useMusicPlayerStore } from '../../../../store/useMusicPlayerStore';

export type MusicUiSoundKind = 'heart' | 'follow' | 'bell' | 'save' | 'switch';
export type MusicContagiousWaveKind = 'love' | 'chime' | 'save' | 'download' | 'error';

const WAVE_COOLDOWN_MS = 240;

export function isMusicMotionDisabled(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    if (useAppStore.getState().settings.disableAllAnimations) return true;
  } catch {
    // store unavailable during SSR/unit test
  }
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

/**
 * Fires selective Tier-2 UI sound ONLY if:
 * 1. Global settings.soundEnabled is true, AND
 * 2. The Music Player is NOT currently playing audio (never competes with music!).
 */
export function playMusicUiSound(kind: MusicUiSoundKind, active: boolean): void {
  try {
    const soundEnabled = useAppStore.getState().settings.soundEnabled;
    if (!soundEnabled) return;
    const playerStatus = useMusicPlayerStore.getState().status;
    if (playerStatus === 'playing') return;
    if (kind === 'heart') {
      soundEffects.heartLike(active, true);
    } else {
      soundEffects.livingAction(kind, active, true);
    }
  } catch {
    // Safe no-op in headless/test environments
  }
}

const slotAnims = new WeakMap<Element, Animation>();
const widthAnims = new WeakMap<HTMLElement, Animation>();
const blushTimers = new WeakMap<HTMLElement, { start: number; end: number }>();
const lastWaveByOrigin = new WeakMap<HTMLElement, { time: number; kind: MusicContagiousWaveKind }>();

const ALL_BLUSH_CLASSES = [
  'music-blush-love',
  'music-blush-chime',
  'music-blush-save',
  'music-blush-download',
  'music-blush-error',
] as const;

const BLUSH_CLASS_BY_KIND: Record<MusicContagiousWaveKind, string> = {
  love: 'music-blush-love',
  chime: 'music-blush-chime',
  save: 'music-blush-save',
  download: 'music-blush-download',
  error: 'music-blush-error',
};

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function runSlotAnim(slotEl: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
  const prev = slotAnims.get(slotEl);
  if (prev) prev.cancel();
  if (typeof slotEl.animate !== 'function') return null;
  const anim = slotEl.animate(keyframes, options);
  slotAnims.set(slotEl, anim);
  anim.onfinish = () => {
    if (slotAnims.get(slotEl) === anim) slotAnims.delete(slotEl);
  };
  return anim;
}

/**
 * Triggers a decaying Domino Shoulder-Bump on right-hand `.music-slot-wrap`
 * siblings on the same horizontal row when a button changes width (e.g. Seguir -> Seguindo).
 */
export function triggerDominoNeighbors(triggerEl: HTMLElement | null, expanding: boolean, deltaPx = 18): void {
  if (!triggerEl || isMusicMotionDisabled()) return;
  const mySlot = triggerEl.closest('.music-slot-wrap') as HTMLElement | null;
  const parent = mySlot?.parentElement;
  if (!mySlot || !parent) return;

  const myRect = mySlot.getBoundingClientRect();
  const allSlots = Array.from(parent.children).filter((c): c is HTMLElement =>
    c.classList.contains('music-slot-wrap'),
  );
  const myIdx = allSlots.indexOf(mySlot);
  if (myIdx < 0) return;

  const rightNeighbors = allSlots.slice(myIdx + 1).filter((neighborSlot) => {
    const nRect = neighborSlot.getBoundingClientRect();
    if (nRect.width <= 0 || nRect.height <= 0) return false;
    return Math.abs(nRect.top - myRect.top) < Math.max(12, myRect.height * 0.6);
  });
  const pushScale = Math.min(1.12, Math.max(0.55, Math.abs(deltaPx) / 17));

  rightNeighbors.forEach((neighborSlot, step) => {
    const decay = step === 0 ? 1.0 : step === 1 ? 0.55 : Math.pow(0.47, step);
    const contactDelay = 40 + step * 80;

    if (expanding) {
      const tiltDeg = 13.0 * decay * pushScale;
      const recoilX = 7.2 * decay * pushScale;
      const squashX = 1 - 0.1 * decay * pushScale;
      const stretchY = 1 + 0.08 * decay * pushScale;
      runSlotAnim(
        neighborSlot,
        [
          { transform: 'translateX(0px) rotate(0deg) scale(1, 1)' },
          {
            transform: `translateX(${recoilX.toFixed(2)}px) rotate(${tiltDeg.toFixed(2)}deg) scale(${squashX.toFixed(3)}, ${stretchY.toFixed(3)})`,
            offset: 0.36,
          },
          {
            transform: `translateX(${(-recoilX * 0.28).toFixed(2)}px) rotate(${(-tiltDeg * 0.3).toFixed(2)}deg) scale(${(1 + 0.024 * decay).toFixed(3)}, ${(1 - 0.02 * decay).toFixed(3)})`,
            offset: 0.7,
          },
          { transform: 'translateX(0px) rotate(0deg) scale(1, 1)' },
        ],
        { duration: 390 + step * 26, delay: contactDelay, easing: 'cubic-bezier(0.25, 1, 0.5, 1)' },
      );
    } else {
      const settleTilt = -4.0 * decay * pushScale;
      const settleX = -2.0 * decay * pushScale;
      runSlotAnim(
        neighborSlot,
        [
          { transform: 'translateX(0px) rotate(0deg)' },
          { transform: `translateX(${settleX.toFixed(2)}px) rotate(${settleTilt.toFixed(2)}deg)`, offset: 0.42 },
          { transform: 'translateX(0px) rotate(0deg)' },
        ],
        { duration: 290 + step * 24, delay: 25 + step * 52, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
      );
    }
  });
}

/**
 * Smoothly animates a button's unscaled CSS width across a React state toggle
 * and cascades the physical domino bump to its right-side siblings.
 */
export function animateButtonWidthChange(btn: HTMLElement, startWidthPx: number): number {
  widthAnims.get(btn)?.cancel();
  const endW = parseFloat(getComputedStyle(btn).width);
  const deltaW = endW - startWidthPx;
  if (Math.abs(deltaW) < 1.5 || isMusicMotionDisabled() || typeof btn.animate !== 'function') return endW;

  const expanding = deltaW > 0;
  const overshoot = expanding ? 2.5 : -1.5;
  const shell = btn.querySelector('.music-btn-shell') as HTMLElement | null;
  if (shell) shell.style.overflow = 'hidden';

  const anim = btn.animate(
    [
      { width: `${startWidthPx}px` },
      { width: `${endW + overshoot}px`, offset: 0.72 },
      { width: `${endW}px` },
    ],
    { duration: 340, easing: 'cubic-bezier(0.25, 1, 0.5, 1)' },
  );
  widthAnims.set(btn, anim);
  const cleanup = () => {
    if (shell) shell.style.overflow = '';
    if (widthAnims.get(btn) === anim) widthAnims.delete(btn);
  };
  anim.onfinish = cleanup;
  anim.oncancel = cleanup;

  triggerDominoNeighbors(btn, expanding, deltaW);
  return endW;
}

/**
 * Spawns a soft expanding halo ring inside a button shell on ♥ Like.
 */
export function spawnHeartHalo(originBtn: HTMLElement | null): void {
  if (!originBtn || isMusicMotionDisabled()) return;
  const host = (originBtn.querySelector('.music-btn-shell') as HTMLElement | null) || originBtn;
  const ring = document.createElement('span');
  ring.className = 'music-halo-ring';
  ring.setAttribute('aria-hidden', 'true');
  host.appendChild(ring);
  window.setTimeout(() => ring.remove(), 480);
}

function getOrCreateWaveBackdrop(host: HTMLElement): HTMLElement {
  const existing = Array.from(host.children).find((c): c is HTMLElement =>
    c.classList.contains('music-wave-backdrop'),
  );
  if (existing) return existing;
  const backdrop = document.createElement('div');
  backdrop.className = 'music-wave-backdrop';
  backdrop.setAttribute('aria-hidden', 'true');
  host.insertBefore(backdrop, host.firstChild);
  return backdrop;
}

/**
 * Emits a wavefront-synced contagious wave across sibling `.music-slot-wrap`
 * controls inside `[data-music-wave-host]` (or the nearest row).
 * Applies a smooth ~240ms per-origin cooldown to avoid stacking waves in fast
 * batches while never swallowing a critical transition into `'error'`.
 */
export function emitContagiousWave(originBtn: HTMLElement | null, kind: MusicContagiousWaveKind): void {
  if (!originBtn || isMusicMotionDisabled()) return;
  const now = nowMs();
  const prevWave = lastWaveByOrigin.get(originBtn);
  if (prevWave && now - prevWave.time < WAVE_COOLDOWN_MS) {
    const isCriticalErrorTransition = kind === 'error' && prevWave.kind !== 'error';
    if (!isCriticalErrorTransition) return;
  }
  lastWaveByOrigin.set(originBtn, { time: now, kind });

  const mySlot = originBtn.closest('.music-slot-wrap') as HTMLElement | null;
  const waveHost = originBtn.closest('[data-music-wave-host]') as HTMLElement | null;
  const row = mySlot?.parentElement;
  const origRect = originBtn.getBoundingClientRect();
  const originCenterX = origRect.left + origRect.width / 2;
  const originCenterY = origRect.top + origRect.height / 2;
  const waveFrontSpeed = kind === 'love' ? 1.05 : kind === 'error' ? 1.22 : 1.15;
  const blushClass = BLUSH_CLASS_BY_KIND[kind];

  // Floating micro-hearts anchored directly to the origin button (always above!)
  if (kind === 'love') {
    [
      { ch: '♥', x1: -15, y1: -13, x2: -26, y2: -34, r: -14, r2: -24, d: 0 },
      { ch: '♥', x1: 15, y1: -15, x2: 26, y2: -36, r: 14, r2: 24, d: 40 },
      { ch: '✦', x1: -2, y1: -19, x2: -6, y2: -40, r: -8, r2: 10, d: 75 },
      { ch: '♥', x1: 6, y1: -18, x2: 12, y2: -39, r: 10, r2: -8, d: 105 },
    ].forEach((o) => {
      const h = document.createElement('span');
      h.className = 'music-mini-heart';
      h.textContent = o.ch;
      h.style.left = '50%';
      h.style.top = '50%';
      h.style.marginLeft = '-5px';
      h.style.marginTop = '-6px';
      h.style.setProperty('--hx1', `${o.x1}px`);
      h.style.setProperty('--hy1', `${o.y1}px`);
      h.style.setProperty('--hx2', `${o.x2}px`);
      h.style.setProperty('--hy2', `${o.y2}px`);
      h.style.setProperty('--hr', `${o.r}deg`);
      h.style.setProperty('--hr2', `${o.r2}deg`);
      h.style.animationDelay = `${o.d}ms`;
      originBtn.appendChild(h);
      window.setTimeout(() => h.remove(), 820);
    });
  }

  // Sweeping radial aura across the full `[data-music-wave-host]` surface
  if (waveHost) {
    const hostRect = waveHost.getBoundingClientRect();
    const cx = originCenterX - hostRect.left;
    const cy = originCenterY - hostRect.top;
    const peakRatio = 0.61;
    const maxEdgeDist = Math.max(cx, hostRect.width - cx, 180) + 70;
    const maxRadius = Math.max(maxEdgeDist / peakRatio, 360);
    const waveDuration = Math.round(maxRadius / waveFrontSpeed);

    const backdrop = getOrCreateWaveBackdrop(waveHost);
    const aura = document.createElement('span');
    aura.className = `music-aura-wave music-aura-${kind}`;
    aura.setAttribute('aria-hidden', 'true');
    Object.assign(aura.style, {
      left: `${cx}px`,
      top: `${cy}px`,
      width: `${maxRadius * 2}px`,
      height: `${maxRadius * 2}px`,
    });
    backdrop.appendChild(aura);
    if (typeof aura.animate === 'function') {
      const auraAnim = aura.animate(
        [
          { transform: 'translate(-50%, -50%) scale(0.03)', opacity: 0.95 },
          { transform: 'translate(-50%, -50%) scale(0.55)', opacity: 0.72, offset: 0.55 },
          { transform: 'translate(-50%, -50%) scale(1)', opacity: 0 },
        ],
        { duration: waveDuration, easing: 'linear' },
      );
      auraAnim.onfinish = () => aura.remove();
    } else {
      window.setTimeout(() => aura.remove(), 700);
    }
  }

  // Gather targets across the host (for Love/Save/Chime)
  let targets: HTMLElement[] = [];
  if (waveHost) {
    targets = Array.from(waveHost.querySelectorAll('.music-slot-wrap'));
  } else if (row) {
    targets = Array.from(row.children).filter((c): c is HTMLElement =>
      c.classList.contains('music-slot-wrap'),
    );
  }

  targets.forEach((slotEl) => {
    if (slotEl === mySlot) return;
    if (mySlot && slotEl.contains(mySlot)) return;

    const r = slotEl.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;

    const targetVisual =
      (slotEl.querySelector('.music-btn-shell, .music-tier1, .music-action-menu-face') as HTMLElement | null) ||
      (slotEl.querySelector('button') as HTMLElement | null);
    if (!targetVisual) return;

    const centerX = r.left + r.width / 2;
    const centerY = r.top + r.height / 2;
    const distPx = Math.hypot(centerX - originCenterX, centerY - originCenterY);
    const dir = centerX >= originCenterX ? 1 : -1;

    const hitDelay = Math.max(25, Math.round(distPx / waveFrontSpeed));
    const energy = Math.max(0.22, 1 / (1 + distPx / 160));
    const pushX = dir * 5.2 * energy;
    const liftY = -3.8 * energy;
    const tilt = dir * 7.2 * energy;

    if (kind === 'chime') {
      runSlotAnim(
        slotEl,
        [
          { transform: 'translate(0px, 0px) rotate(0deg)' },
          {
            transform: `translate(${(pushX * 0.5).toFixed(2)}px, ${(liftY * 0.35).toFixed(2)}px) rotate(${(tilt * 0.85).toFixed(2)}deg)`,
            offset: 0.25,
          },
          {
            transform: `translate(${(-pushX * 0.3).toFixed(2)}px, 0px) rotate(${(-tilt * 0.6).toFixed(2)}deg)`,
            offset: 0.56,
          },
          { transform: 'translate(0px, 0px) rotate(0deg)' },
        ],
        { duration: 360, delay: hitDelay, easing: 'ease-out' },
      );
    } else {
      runSlotAnim(
        slotEl,
        [
          { transform: 'translate(0px, 0px) rotate(0deg) scale(1)' },
          {
            transform: `translate(${pushX.toFixed(2)}px, ${liftY.toFixed(2)}px) rotate(${tilt.toFixed(2)}deg) scale(${(1 + 0.045 * energy).toFixed(3)})`,
            offset: 0.36,
          },
          {
            transform: `translate(${(-pushX * 0.18).toFixed(2)}px, 0.8px) rotate(${(-tilt * 0.18).toFixed(2)}deg) scale(0.992)`,
            offset: 0.72,
          },
          { transform: 'translate(0px, 0px) rotate(0deg) scale(1)' },
        ],
        { duration: 420, delay: hitDelay, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
      );
    }

    const prevTimers = blushTimers.get(targetVisual);
    if (prevTimers) {
      window.clearTimeout(prevTimers.start);
      window.clearTimeout(prevTimers.end);
    }
    const start = window.setTimeout(() => {
      if (isMusicMotionDisabled()) return;
      targetVisual.style.setProperty('--blush-a', energy.toFixed(2));
      targetVisual.classList.remove(...ALL_BLUSH_CLASSES);
      targetVisual.classList.add(blushClass);
    }, hitDelay);
    const end = window.setTimeout(() => {
      targetVisual.classList.remove(blushClass);
      targetVisual.style.removeProperty('--blush-a');
      blushTimers.delete(targetVisual);
    }, hitDelay + 340);
    blushTimers.set(targetVisual, { start, end });
  });
}

/**
 * Spawns 2 subtle emerald sparks and a soft halo ring when a download
 * genuinely completes (never on click, error, or initial hydration).
 */
export function spawnDownloadSparks(originBtn: HTMLElement | null): void {
  if (!originBtn || isMusicMotionDisabled()) return;
  const host = (originBtn.querySelector('.music-btn-shell') as HTMLElement | null) || originBtn;
  const ring = document.createElement('span');
  ring.className = 'music-halo-ring is-download';
  ring.setAttribute('aria-hidden', 'true');
  host.appendChild(ring);
  window.setTimeout(() => ring.remove(), 480);

  // Exactly 2 subtle sparks rising diagonally from the upper corners
  [
    { x1: -10, y1: -11, x2: -17, y2: -23, r: -14, d: 0 },
    { x1: 10, y1: -12, x2: 18, y2: -24, r: 16, d: 55 },
  ].forEach((sp) => {
    const el = document.createElement('span');
    el.className = 'music-dl-spark';
    el.setAttribute('aria-hidden', 'true');
    el.textContent = '✦';
    el.style.left = '50%';
    el.style.top = '50%';
    el.style.marginLeft = '-4px';
    el.style.marginTop = '-5px';
    el.style.setProperty('--sx1', `${sp.x1}px`);
    el.style.setProperty('--sy1', `${sp.y1}px`);
    el.style.setProperty('--sx2', `${sp.x2}px`);
    el.style.setProperty('--sy2', `${sp.y2}px`);
    el.style.setProperty('--sr', `${sp.r}deg`);
    el.style.animationDelay = `${sp.d}ms`;
    originBtn.appendChild(el);
    window.setTimeout(() => el.remove(), 640);
  });

  const visual = originBtn.querySelector('.music-fx-layer');
  if (visual) {
    visual.classList.remove('music-dl-pop');
    void visual.getBoundingClientRect();
    visual.classList.add('music-dl-pop');
    visual.addEventListener('animationend', () => visual.classList.remove('music-dl-pop'), { once: true });
  }
}

/**
 * Triggers a subtle horizontal shake when an offline download fails.
 */
export function triggerDownloadErrorShake(originBtn: HTMLElement | null): void {
  if (!originBtn || isMusicMotionDisabled()) return;
  const visual = originBtn.querySelector('.music-fx-layer') || originBtn;
  visual.classList.remove('music-dl-shake');
  void visual.getBoundingClientRect();
  visual.classList.add('music-dl-shake');
  visual.addEventListener('animationend', () => visual.classList.remove('music-dl-shake'), { once: true });
}
