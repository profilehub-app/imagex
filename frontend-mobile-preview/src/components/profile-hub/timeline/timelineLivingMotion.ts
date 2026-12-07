/**
 * IMAGEX "Híbrida Viva" Motion & Selective Sound helpers for Timeline Hub.
 * Strictly honors AGENTS.md §4 & §5:
 * - Respects prefers-reduced-motion and global settings.disableAllAnimations.
 * - Auto-mutes UI sounds whenever the Music Player OR any video/audio element
 *   on the page is actively playing media.
 * - Provides stationary-hitbox relief triggers, unscaled Domino Width Push,
 *   and Wavefront-Synced Contagious Waves across `.tl-slot-wrap` siblings.
 */

import { soundEffects } from '../../../services/soundEffects';
import { useAppStore } from '../../../store/useAppStore';
import { useMusicPlayerStore } from '../../../store/useMusicPlayerStore';

export type TimelineUiSoundKind = 'heart' | 'follow' | 'bell' | 'save' | 'switch';

export function isTimelineMotionDisabled(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    if (useAppStore.getState().settings?.disableAllAnimations) return true;
  } catch {
    // Store unavailable during SSR or isolated tests
  }
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

/**
 * Returns true if any audio/music/video media is currently playing in the app
 * so selective Tier-2 UI chimes NEVER compete with media playback.
 */
export function isAnyMediaActivelyPlaying(): boolean {
  try {
    if (useMusicPlayerStore.getState().status === 'playing') return true;
  } catch {
    // Music store optional in isolated tests
  }
  if (typeof document !== 'undefined') {
    const mediaEls = document.querySelectorAll('video, audio');
    for (const el of Array.from(mediaEls)) {
      const m = el as HTMLMediaElement;
      if (!m.paused && !m.ended && !m.muted && m.readyState > 0) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Fires selective Tier-2 UI sound ONLY if:
 * 1. Global settings.soundEnabled is true, AND
 * 2. No Music Player or unmuted <video>/<audio> is actively playing.
 */
export function playTimelineUiSound(
  kind: TimelineUiSoundKind,
  active: boolean,
): void {
  try {
    const soundEnabled = Boolean(useAppStore.getState().settings?.soundEnabled);
    if (!soundEnabled) return;
    if (isAnyMediaActivelyPlaying()) return;
    if (kind === 'heart') {
      soundEffects.heartLike(active, true);
    } else {
      soundEffects.livingAction(kind, active, true);
    }
  } catch {
    // Safe no-op in headless/SSR test environments
  }
}

const slotAnims = new WeakMap<Element, Animation>();
const widthAnims = new WeakMap<HTMLElement, Animation>();
const blushTimers = new WeakMap<HTMLElement, { start: number; end: number }>();

function runSlotAnim(
  slotEl: Element,
  keyframes: Keyframe[],
  options: KeyframeAnimationOptions,
) {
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
 * Triggers a decaying Domino Shoulder-Bump on right-hand `.tl-slot-wrap`
 * siblings when an emotional button changes width (e.g. Seguir -> Seguindo).
 */
export function triggerTimelineDominoNeighbors(
  triggerEl: HTMLElement | null,
  expanding: boolean,
  deltaPx = 18,
): void {
  if (!triggerEl || isTimelineMotionDisabled()) return;
  const mySlot = triggerEl.closest('.tl-slot-wrap') as HTMLElement | null;
  const parent = mySlot?.parentElement;
  if (!mySlot || !parent) return;

  const allSlots = Array.from(parent.children).filter((c): c is HTMLElement =>
    c.classList.contains('tl-slot-wrap'),
  );
  const myIdx = allSlots.indexOf(mySlot);
  if (myIdx < 0) return;

  const rightNeighbors = allSlots.slice(myIdx + 1);
  const pushScale = Math.min(1.12, Math.max(0.55, Math.abs(deltaPx) / 17));

  rightNeighbors.forEach((neighborSlot, step) => {
    const shell = neighborSlot.querySelector('.tl-btn-shell');
    if (
      !shell ||
      shell.getBoundingClientRect().top >= mySlot.getBoundingClientRect().bottom
    ) {
      return;
    }
    const decay = step === 0 ? 1.0 : step === 1 ? 0.55 : Math.pow(0.47, step);
    const contactDelay = 40 + step * 80;

    if (expanding) {
      const tiltDeg = 13.0 * decay * pushScale;
      const recoilX = 7.2 * decay * pushScale;
      const squashX = 1 - 0.1 * decay * pushScale;
      const stretchY = 1 + 0.08 * decay * pushScale;
      runSlotAnim(
        shell,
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
        {
          duration: 390 + step * 26,
          delay: contactDelay,
          easing: 'cubic-bezier(0.25, 1, 0.5, 1)',
          composite: 'add',
        },
      );
    } else {
      const settleTilt = -4.0 * decay * pushScale;
      const settleX = -2.0 * decay * pushScale;
      runSlotAnim(
        shell,
        [
          { transform: 'translateX(0px) rotate(0deg)' },
          {
            transform: `translateX(${settleX.toFixed(2)}px) rotate(${settleTilt.toFixed(2)}deg)`,
            offset: 0.42,
          },
          { transform: 'translateX(0px) rotate(0deg)' },
        ],
        {
          duration: 290 + step * 24,
          delay: 25 + step * 52,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          composite: 'add',
        },
      );
    }
  });
}

/**
 * Smoothly animates a button's unscaled CSS width across a React state toggle
 * and cascades the physical domino bump to its right-side siblings.
 */
export function animateTimelineButtonWidthChange(
  btn: HTMLElement,
  startWidthPx: number,
): number {
  widthAnims.get(btn)?.cancel();
  const endW = parseFloat(getComputedStyle(btn).width);
  const deltaW = endW - startWidthPx;
  if (
    Math.abs(deltaW) < 1.5 ||
    isTimelineMotionDisabled() ||
    typeof btn.animate !== 'function'
  ) {
    return endW;
  }

  const expanding = deltaW > 0;
  const overshoot = expanding ? 2.5 : -1.5;

  const anim = btn.animate(
    [
      { width: `${startWidthPx}px` },
      { width: `${endW + overshoot}px`, offset: 0.72 },
      { width: `${endW}px` },
    ],
    { duration: 340, easing: 'cubic-bezier(0.25, 1, 0.5, 1)' },
  );
  widthAnims.set(btn, anim);
  anim.onfinish = () => {
    if (widthAnims.get(btn) === anim) widthAnims.delete(btn);
  };

  triggerTimelineDominoNeighbors(btn, expanding, deltaW);
  return endW;
}

/**
 * Spawns a soft expanding halo ring inside a button shell on ♥ Like.
 */
export function spawnTimelineHeartHalo(originBtn: HTMLElement | null): void {
  if (!originBtn || isTimelineMotionDisabled()) return;
  const host =
    (originBtn.querySelector('.tl-btn-shell') as HTMLElement | null) ||
    originBtn;
  const ring = document.createElement('span');
  ring.className = 'tl-halo-ring';
  ring.setAttribute('aria-hidden', 'true');
  host.appendChild(ring);
  window.setTimeout(() => ring.remove(), 480);
}

/**
 * Emits a wavefront-synced contagious Love, Chime, or Save wave across
 * sibling `.tl-slot-wrap` controls inside `[data-tl-wave-host]` / action bar.
 */
export function emitTimelineContagiousWave(
  originBtn: HTMLElement | null,
  kind: 'love' | 'chime' | 'save',
): void {
  if (!originBtn || isTimelineMotionDisabled()) return;
  const mySlot = originBtn.closest('.tl-slot-wrap') as HTMLElement | null;
  const row =
    (originBtn.closest('[data-tl-wave-host]') as HTMLElement | null) ||
    mySlot?.parentElement ||
    null;
  const origRect = originBtn.getBoundingClientRect();
  const originCenterX = origRect.left + origRect.width / 2;
  const originCenterY = origRect.top + origRect.height / 2;
  const waveFrontSpeed = kind === 'love' ? 1.05 : 1.15;
  const blushClass = kind === 'love' ? 'tl-blush-love' : 'tl-blush-chime';

  if (kind === 'love') {
    [
      { ch: '♥', x1: -14, y1: -12, x2: -24, y2: -32, r: -14, r2: -24, d: 0 },
      { ch: '♥', x1: 14, y1: -14, x2: 24, y2: -34, r: 14, r2: 24, d: 40 },
      { ch: '✦', x1: -2, y1: -18, x2: -6, y2: -38, r: -8, r2: 10, d: 75 },
    ].forEach((o) => {
      const h = document.createElement('span');
      h.className = 'tl-mini-heart';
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
      window.setTimeout(() => h.remove(), 800);
    });
  }

  if (!mySlot || !row) return;
  const allSlots = Array.from(row.querySelectorAll('.tl-slot-wrap')).filter(
    (el): el is HTMLElement => el instanceof HTMLElement,
  );
  const originIndex = allSlots.indexOf(mySlot);
  const targets =
    kind === 'save'
      ? allSlots.slice(Math.max(0, originIndex - 1), originIndex + 2)
      : allSlots;

  if (kind !== 'save') {
    const radius = Math.max(
      45,
      ...targets.map((slot) => {
        const rect = slot.getBoundingClientRect();
        return Math.hypot(
          rect.left + rect.width / 2 - originCenterX,
          rect.top + rect.height / 2 - originCenterY,
        );
      }),
    );
    const aura = document.createElement('span');
    aura.className = `tl-aura-wave tl-aura-${kind}`;
    aura.setAttribute('aria-hidden', 'true');
    Object.assign(aura.style, {
      left: '50%',
      top: '50%',
      width: `${radius * 2}px`,
      height: `${radius * 2}px`,
    });
    originBtn.appendChild(aura);
    if (typeof aura.animate === 'function') {
      aura.animate(
        [
          { transform: 'translate(-50%, -50%) scale(0)', opacity: 1 },
          { transform: 'translate(-50%, -50%) scale(1.25)', opacity: 0 },
        ],
        {
          duration: (radius * 1.25) / waveFrontSpeed,
          easing: 'linear',
        },
      ).onfinish = () => aura.remove();
    } else {
      window.setTimeout(() => aura.remove(), 350);
    }
  }

  targets.forEach((slotEl) => {
    if (slotEl === mySlot) return;
    const targetVisual =
      (slotEl.querySelector('.tl-btn-shell') as HTMLElement | null) ||
      (slotEl.querySelector('button') as HTMLElement | null);
    if (!targetVisual) return;

    const r = slotEl.getBoundingClientRect();
    const centerX = r.left + r.width / 2;
    const distPx = Math.hypot(
      centerX - originCenterX,
      r.top + r.height / 2 - originCenterY,
    );
    const dir = centerX >= originCenterX ? 1 : -1;

    const hitDelay = Math.round(distPx / waveFrontSpeed);
    const energy = Math.max(0.22, 1 / (1 + distPx / 150));
    const pushX = dir * 5.2 * energy;
    const liftY = -3.8 * energy;
    const tilt = dir * 7.2 * energy;

    const isShell = targetVisual.matches('.tl-btn-shell');
    if (isShell && kind !== 'love') {
      runSlotAnim(
        targetVisual,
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
        {
          duration: 360,
          delay: hitDelay,
          easing: 'ease-out',
          composite: 'add',
        },
      );
    } else if (isShell) {
      runSlotAnim(
        targetVisual,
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
        {
          duration: 420,
          delay: hitDelay,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          composite: 'add',
        },
      );
    }

    if (kind === 'save') return;
    const prevTimers = blushTimers.get(targetVisual);
    if (prevTimers) {
      window.clearTimeout(prevTimers.start);
      window.clearTimeout(prevTimers.end);
    }
    const start = window.setTimeout(() => {
      if (isTimelineMotionDisabled()) return;
      targetVisual.style.setProperty('--blush-a', energy.toFixed(2));
      targetVisual.classList.remove('tl-blush-love', 'tl-blush-chime');
      targetVisual.classList.add(blushClass);
    }, hitDelay);
    const end = window.setTimeout(() => {
      targetVisual.classList.remove(blushClass);
      targetVisual.style.removeProperty('--blush-a');
      blushTimers.delete(targetVisual);
    }, hitDelay + 330);
    blushTimers.set(targetVisual, { start, end });
  });
}
