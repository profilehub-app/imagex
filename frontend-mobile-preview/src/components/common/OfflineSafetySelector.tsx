import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Eye, Layers, Shield, ShieldCheck, type LucideIcon } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import { ModalPortal } from './ModalPortal';

export type OfflineSafetyFilter = 'all' | 'sfw' | 'nsfw';

export interface OfflineSafetySelectorProps {
  value: OfflineSafetyFilter;
  onChange: (next: OfflineSafetyFilter) => void;
  counts: { all: number; sfw: number; nsfw: number };
  frosted?: boolean;
  size?: 'sm' | 'md';
  testId?: string;
  label?: string;
  allLabel?: string;
  sfwLabel?: string;
  nsfwLabel?: string;
  className?: string;
}

export const OfflineSafetySelector: React.FC<OfflineSafetySelectorProps> = ({
  value,
  onChange,
  counts,
  frosted: frostedProp,
  size = 'md',
  testId = 'offline-safety-selector',
  label,
  allLabel,
  sfwLabel = 'SFW',
  nsfwLabel = 'NSFW',
  className = '',
}) => {
  const settings = useAppStore(s => s.settings);
  const isEn = settings.language === 'en-US';
  const noAnim = Boolean(settings.disableAllAnimations);
  const frosted = frostedProp ?? (settings.interactiveMeshBackground === true && !noAnim);

  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; minWidth: number }>({
    top: 0,
    left: 0,
    minWidth: 196,
  });

  const resolvedAriaLabel =
    label || (isEn ? 'Filter by content safety rating' : 'Filtrar por classificação de conteúdo');
  const resolvedAllLabel = allLabel || (isEn ? 'All' : 'Todos');

  const options: Array<{
    id: OfflineSafetyFilter;
    label: string;
    desc: string;
    count: number;
    Icon: LucideIcon;
  }> = [
    {
      id: 'all',
      label: resolvedAllLabel,
      desc: isEn ? 'Show SFW and NSFW' : 'Mostrar SFW e NSFW',
      count: counts.all,
      Icon: Layers,
    },
    {
      id: 'sfw',
      label: sfwLabel,
      desc: isEn ? 'Safe items only' : 'Apenas itens seguros',
      count: counts.sfw,
      Icon: ShieldCheck,
    },
    {
      id: 'nsfw',
      label: nsfwLabel,
      desc: isEn ? 'Restricted items only' : 'Apenas itens restritos',
      count: counts.nsfw,
      Icon: Eye,
    },
  ];

  const activeOption = options.find(opt => opt.id === value) || options[0];

  const updatePosition = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const minWidth = Math.max(204, Math.round(rect.width));
    const estimatedHeight = 166;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 768;

    let left = rect.right - minWidth;
    if (left < 12) left = Math.max(12, rect.left);
    if (left + minWidth > vw - 12) left = Math.max(12, vw - minWidth - 12);

    const spaceBelow = vh - rect.bottom;
    const top =
      spaceBelow < estimatedHeight + 16 && rect.top > estimatedHeight + 16
        ? Math.max(12, rect.top - estimatedHeight - 8)
        : Math.min(vh - estimatedHeight - 12, rect.bottom + 8);

    setMenuPos({ top: Math.round(top), left: Math.round(left), minWidth });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onScrollOrResize = () => updatePosition();

    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('touchstart', onPointerDown, { passive: true });
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('touchstart', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [open, updatePosition]);

  const sizeCls =
    size === 'sm'
      ? 'h-[30px] px-2.5 rounded-[12px] text-xs gap-1.5'
      : 'h-[40px] px-3 rounded-xl text-xs gap-2';

  const triggerSurfaceCls = frosted
    ? `backdrop-blur-xl border text-[var(--text-primary)] shadow-[inset_0_1px_0_rgba(255,255,255,0.16),0_6px_18px_rgba(0,0,0,0.22)] ${
        open
          ? 'border-[var(--accent-color)]/70 bg-[color-mix(in_srgb,var(--bg-surface-elevated)_62%,transparent)]'
          : 'border-white/15 bg-[color-mix(in_srgb,var(--bg-surface-elevated)_48%,transparent)] hover:border-[var(--accent-color)]/60 hover:bg-[color-mix(in_srgb,var(--bg-surface-elevated)_58%,transparent)]'
      }`
    : `bg-surface-elevated border text-[var(--text-primary)] shadow-sm ${
        open
          ? 'border-[var(--accent-color)]/70'
          : 'border-border hover:border-[var(--border-focus)] hover:bg-surface-hover'
      }`;

  const menuSurfaceCls = frosted
    ? 'glass-panel-elevated backdrop-blur-2xl border border-white/15 shadow-[inset_0_1px_0_rgba(255,255,255,0.18),0_18px_42px_rgba(0,0,0,0.45)]'
    : 'bg-surface-elevated border border-border shadow-2xl';

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid={`${testId}-trigger`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${resolvedAriaLabel}: ${activeOption.label} (${activeOption.count})`}
        onClick={() => setOpen(prev => !prev)}
        className={`inline-flex items-center justify-between font-semibold leading-tight shrink-0 cursor-pointer transition-all select-none ${sizeCls} ${triggerSurfaceCls} ${className}`.trim()}
      >
        <span className="inline-flex items-center gap-1.5 min-w-0">
          <Shield
            size={13}
            aria-hidden="true"
            className="shrink-0 text-[var(--accent-color)]"
          />
          <span className="truncate">{activeOption.label}</span>
          <span className="tabular-nums text-[var(--text-muted)] font-medium">
            ({activeOption.count})
          </span>
        </span>
        <ChevronDown
          size={13}
          aria-hidden="true"
          className={`shrink-0 text-[var(--text-muted)] ${
            noAnim ? '' : 'transition-transform duration-200'
          } ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <ModalPortal>
          <div
            ref={menuRef}
            role="listbox"
            data-testid={testId}
            aria-label={resolvedAriaLabel}
            style={{
              position: 'fixed',
              top: menuPos.top,
              left: menuPos.left,
              minWidth: menuPos.minWidth,
              zIndex: 1400,
            }}
            className={`p-1.5 rounded-2xl ${menuSurfaceCls}`}
          >
            <div className="flex flex-col gap-1">
              {options.map(opt => {
                const selected = opt.id === value;
                const Icon = opt.Icon;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-testid={`${testId}-option-${opt.id}`}
                    onClick={() => {
                      onChange(opt.id);
                      setOpen(false);
                      triggerRef.current?.focus();
                    }}
                    className={`w-full flex items-center justify-between gap-3 px-2.5 py-2 rounded-xl border text-left cursor-pointer transition-colors ${
                      selected
                        ? 'bg-[color-mix(in_srgb,var(--accent-color)_18%,transparent)] border-[var(--accent-color)]/50 text-[var(--text-primary)]'
                        : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[color-mix(in_srgb,var(--bg-surface-hover)_65%,transparent)]'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <Icon
                        size={14}
                        className={`shrink-0 ${
                          selected ? 'text-[var(--accent-color)]' : 'text-[var(--text-muted)]'
                        }`}
                      />
                      <span className="min-w-0">
                        <span className="block text-xs font-semibold leading-tight truncate">
                          {opt.label}
                        </span>
                        <span className="block text-[11px] leading-tight text-[var(--text-muted)] truncate mt-0.5">
                          {opt.desc}
                        </span>
                      </span>
                    </span>
                    <span className="flex items-center gap-1.5 shrink-0">
                      <span className="px-1.5 py-0.5 rounded-md bg-[color-mix(in_srgb,var(--bg-main)_50%,transparent)] border border-white/10 text-[11px] font-medium tabular-nums text-[var(--text-secondary)]">
                        {opt.count}
                      </span>
                      {selected && (
                        <Check
                          size={14}
                          aria-hidden="true"
                          className="text-[var(--accent-color)] shrink-0"
                        />
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </ModalPortal>
      )}
    </>
  );
};
