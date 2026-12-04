/**
 * Local PNG Share Card & LAN Link Dialog (Phase 13 / U9 — Plan 3 §6).
 *
 * Generates a 1080x1350 PNG card 100% locally via `<canvas>` (zero remote servers)
 * with embedded zero-dep QR code, supports downloading PNG, copying LAN URL, or native Share API.
 */

import { MusicActionButton } from './MusicActionButton';
import React, { useMemo, useState } from 'react';
import { Check, Copy, Download, Share2 } from 'lucide-react';
import { useAppStore } from '../../../../store/useAppStore';
import { translations } from '../../../../i18n/translations';
import { generateQrMatrix } from '../../../../services/musicQrSvg';
import { MusicBottomSheet } from './MusicBottomSheet';

export interface MusicShareTarget {
  kindLabel: string;
  title: string;
  subtitle: string;
  shareUrl: string;
}

export interface MusicShareDialogProps {
  open: boolean;
  target: MusicShareTarget | null;
  onClose: () => void;
}

export function renderShareCardPngDataUrl(target: MusicShareTarget): string | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 1080;
  canvas.height = 1350;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const grad = ctx.createLinearGradient(0, 0, 1080, 1350);
  grad.addColorStop(0, '#0f172a');
  grad.addColorStop(0.5, '#1e293b');
  grad.addColorStop(1, '#020617');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 1080, 1350);

  // Accent ring glow
  ctx.fillStyle = 'rgba(56, 189, 248, 0.16)';
  ctx.beginPath();
  ctx.arc(540, 420, 320, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#38bdf8';
  ctx.font = 'bold 34px sans-serif';
  ctx.fillText(`IMAGEX MUSIC · ${target.kindLabel.toUpperCase()}`, 84, 140);

  ctx.fillStyle = '#f8fafc';
  ctx.font = 'bold 74px sans-serif';
  ctx.fillText(target.title.slice(0, 26), 84, 340);

  ctx.fillStyle = '#94a3b8';
  ctx.font = '40px sans-serif';
  ctx.fillText(target.subtitle.slice(0, 44), 84, 420);

  // Draw crisp local QR code on card bottom-left
  const matrix = generateQrMatrix(target.shareUrl || target.title);
  const n = matrix.length;
  const qrBox = 320;
  const pad = 20;
  const cell = (qrBox - pad * 2) / n;
  const qx = 84;
  const qy = 920;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(qx, qy, qrBox, qrBox);
  ctx.fillStyle = '#0f172a';
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      if (matrix[r][c]) {
        ctx.fillRect(qx + pad + c * cell, qy + pad + r * cell, Math.ceil(cell), Math.ceil(cell));
      }
    }
  }

  ctx.fillStyle = '#cbd5e1';
  ctx.font = 'bold 30px sans-serif';
  ctx.fillText('IMAGEX · Local LAN Share', 440, 1080);

  return canvas.toDataURL('image/png');
}

export const MusicShareDialog: React.FC<MusicShareDialogProps> = ({ open, target, onClose }) => {
  const language = useAppStore((s) => s.settings.language || 'pt-BR') as 'pt-BR' | 'en-US';
  const t = translations[language]?.musicHub || translations['pt-BR'].musicHub;
  const st = t.share;

  const [copied, setCopied] = useState(false);

  const qrMatrix = useMemo(
    () => (target ? generateQrMatrix(target.shareUrl || target.title) : []),
    [target],
  );

  if (!target) return null;

  const handleDownloadPng = () => {
    const url = renderShareCardPngDataUrl(target);
    if (!url) return;
    const a = document.createElement('a');
    a.href = url;
    a.download = `imagex-music-${target.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32) || 'card'}.png`;
    a.click();
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(target.shareUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore
    }
  };

  const n = qrMatrix.length;
  const quiet = 4;
  const viewSize = n + quiet * 2;
  const qrPath = qrMatrix
    .flatMap((row, r) => row.map((v, c) => (v ? `M${c + quiet},${r + quiet}h1v1h-1z` : '')))
    .join('');

  return (
    <MusicBottomSheet
      open={open}
      onClose={onClose}
      title={st.title}
      closeLabel={t.close}
      dragHandleLabel={t.sheet.dragHandle}
      desktopPresentation="dialog"
      desktopMaxWidth={440}
    >
      <div className="space-y-4">
        {/* Card Preview */}
        <div className="rounded-2xl p-5 bg-gradient-to-br from-slate-900 via-slate-800 to-slate-950 border border-white/15 text-white space-y-4">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-widest text-sky-300">
              IMAGEX Music · {target.kindLabel}
            </p>
            <p className="text-xl font-extrabold mt-1 truncate">{target.title}</p>
            <p className="text-xs text-slate-300 truncate">{target.subtitle}</p>
          </div>
          {n > 0 && (
            <div className="flex items-center gap-3">
              <svg
                viewBox={`0 0 ${viewSize} ${viewSize}`}
                width={96}
                height={96}
                shapeRendering="crispEdges"
                className="rounded-lg bg-white shrink-0"
              >
                <rect width="100%" height="100%" fill="#ffffff" />
                <path d={qrPath} fill="#0f172a" />
              </svg>
              <p className="text-[11px] text-slate-300 leading-relaxed">{st.qrHint}</p>
            </div>
          )}
        </div>

        {/* Actions */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <button
            type="button"
            onClick={handleDownloadPng}
            className="min-h-[44px] px-4 rounded-xl text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] inline-flex items-center justify-center gap-1.5 cute-press"
          >
            <Download size={15} />
            {st.downloadPngBtn}
          </button>
          <MusicActionButton
            onClick={() => void handleCopy()}
            aria-pressed={copied}
            icon={<Copy size={15} />}
            activeIcon={<Check size={15} className="text-emerald-400" />}
            iconSize={15}
            label={copied ? st.copiedLink : st.copyLinkBtn}
            className="h-11 text-xs font-bold"
            shellClassName="px-4 border-[var(--tl-border-strong,rgba(148,163,184,0.28))]"
          />
        </div>

        {typeof navigator !== 'undefined' && typeof navigator.share === 'function' && (
          <button
            type="button"
            onClick={() =>
              void navigator
                .share({ title: target.title, text: target.subtitle, url: target.shareUrl })
                .catch(() => undefined)
            }
            className="w-full min-h-[40px] rounded-xl text-xs font-semibold text-[var(--music-accent-strong)] hover:bg-white/5 inline-flex items-center justify-center gap-1.5"
          >
            <Share2 size={14} />
            {st.nativeShareBtn}
          </button>
        )}
      </div>
    </MusicBottomSheet>
  );
};
