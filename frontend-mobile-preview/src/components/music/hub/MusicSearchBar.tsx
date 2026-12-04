/**
 * Unified Search Bar + 3-stage Mobile Search + 100% local instant suggestions +
 * Spotify / YouTube Music link auto-detection banner (Plan 3 §3.4 & §5.3).
 */

import React, { useEffect, useMemo, useRef } from 'react';
import { ArrowLeft, ArrowUpLeft, Link2, Search, X } from 'lucide-react';
import { useMusicStore } from '../../../store/useMusicStore';
import { isRssFeedUrl } from '../../../services/musicCatalogApi';
import { CANONICAL_MOOD_CATALOG } from './parts/MusicCategoryCardGrid';

const MUSIC_LINK_RE =
  /^https?:\/\/(?:open\.spotify\.com\/(?:playlist|album|track)|spotify\.link\/|spoti\.fi\/|(?:music\.|www\.|m\.)?youtube\.com\/(?:playlist|watch|browse)|youtu\.be\/)/i;

export function detectMusicImportLink(raw: string): boolean {
  const cleaned = (raw || '').trim();
  return MUSIC_LINK_RE.test(cleaned) || isRssFeedUrl(cleaned);
}

export interface MusicSearchBarProps {
  query: string;
  stage: 'discovery' | 'typing' | 'results';
  locale: 'pt-BR' | 'en-US';
  placeholder: string;
  clearLabel: string;
  backLabel: string;
  suggestionsTitle: string;
  linkDetectedTitle: string;
  linkDetectedCta: string;
  onQueryChange: (q: string) => void;
  onStageChange: (stage: 'discovery' | 'typing' | 'results') => void;
  onSubmit: (q: string) => void;
  onOpenImportWithLink: (url: string) => void;
  inputRef?: React.RefObject<HTMLInputElement>;
}

export const MusicSearchBar: React.FC<MusicSearchBarProps> = ({
  query,
  stage,
  locale,
  placeholder,
  clearLabel,
  backLabel,
  suggestionsTitle,
  linkDetectedTitle,
  linkDetectedCta,
  onQueryChange,
  onStageChange,
  onSubmit,
  onOpenImportWithLink,
  inputRef: externalInputRef,
}) => {
  const internalRef = useRef<HTMLInputElement>(null);
  const inputRef = externalInputRef || internalRef;

  const recordings = useMusicStore((s) => s.recordings);
  const releases = useMusicStore((s) => s.releases);
  const recentSearches = useMusicStore((s) => s.recentSearches);

  const isLink = detectMusicImportLink(query);

  // Local-only instant suggestions (zero remote requests per keystroke)
  const suggestions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q || isLink) return [];
    const results: string[] = [];
    const seen = new Set<string>();
    const add = (label: string) => {
      const norm = label.trim().toLowerCase();
      if (!norm || seen.has(norm) || !norm.includes(q)) return;
      seen.add(norm);
      results.push(label.trim());
    };
    for (const rs of recentSearches) add(rs.query_raw);
    for (const rel of Object.values(releases)) {
      add(rel.album_title);
      add(rel.album_artist);
    }
    for (const rec of Object.values(recordings)) {
      add(rec.title);
      for (const a of rec.track_artists) add(a);
    }
    for (const mood of CANONICAL_MOOD_CATALOG) {
      add(locale === 'pt-BR' ? mood.labelPt : mood.labelEn);
    }
    return results.slice(0, 7);
  }, [query, isLink, recentSearches, releases, recordings, locale]);

  // Global "/" shortcut to focus search bar safely
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      onStageChange('typing');
      requestAnimationFrame(() => inputRef.current?.focus());
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [inputRef, onStageChange]);

  return (
    <div className="space-y-2.5">
      {/* Stage 1 (Mobile Discovery): button styled as input so keyboard is NOT forced open */}
      {stage === 'discovery' && !query ? (
        <button
          type="button"
          onClick={() => {
            onStageChange('typing');
            requestAnimationFrame(() => inputRef.current?.focus());
          }}
          className="w-full h-12 px-4 rounded-xl bg-[var(--tl-surface-elevated,#1e293b)] border border-[var(--tl-border-strong,rgba(148,163,184,0.24))] flex items-center gap-3 text-left text-base text-[var(--tl-text-secondary,#94a3b8)]"
        >
          <Search size={18} className="shrink-0" />
          <span className="truncate">{placeholder}</span>
        </button>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (isLink) {
              onOpenImportWithLink(query.trim());
              return;
            }
            if (query.trim()) {
              onSubmit(query.trim());
              onStageChange('results');
              inputRef.current?.blur();
            }
          }}
          className="flex items-center gap-2"
        >
          {stage === 'typing' && (
            <button
              type="button"
              onClick={() => {
                inputRef.current?.blur();
                onStageChange(query.trim() ? 'results' : 'discovery');
              }}
              aria-label={backLabel}
              className="music-tier1 w-12 h-12 shrink-0 rounded-full inline-flex items-center justify-center text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
            >
              <ArrowLeft size={20} />
            </button>
          )}

          <div className="flex-1 flex items-center gap-2 h-12 px-3.5 rounded-xl bg-[var(--tl-bg,#0b0f19)] border border-[var(--tl-accent-border,rgba(56,189,248,0.45))]">
            <Search size={18} className="text-[var(--tl-text-secondary,#94a3b8)] shrink-0" />
            <input
              ref={inputRef}
              type="search"
              value={query}
              onFocus={() => onStageChange('typing')}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder={placeholder}
              className="flex-1 min-w-0 bg-transparent text-base text-[var(--tl-text-primary,#f1f5f9)] placeholder:text-[var(--tl-text-secondary,#94a3b8)] focus:outline-none"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  onQueryChange('');
                  onStageChange('discovery');
                }}
                aria-label={clearLabel}
                className="min-w-[40px] min-h-[40px] rounded-full flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:text-[var(--tl-text-primary,#f1f5f9)]"
              >
                <X size={16} />
              </button>
            )}
          </div>
        </form>
      )}

      {/* Automatic Link Detection Banner (§5.3) */}
      {isLink && (
        <div className="flex items-center justify-between gap-3 rounded-xl px-4 py-3 bg-[var(--tl-accent-soft,rgba(56,189,248,0.15))] border border-[var(--tl-accent-border,rgba(56,189,248,0.4))]">
          <div className="flex items-center gap-2.5 min-w-0">
            <Link2 size={18} className="text-[var(--music-accent-strong)] shrink-0" />
            <div className="min-w-0">
              <p className="text-sm font-bold text-[var(--tl-text-primary,#f1f5f9)]">
                {linkDetectedTitle}
              </p>
              <p className="text-xs text-[var(--tl-text-secondary,#94a3b8)] truncate">{query.trim()}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onOpenImportWithLink(query.trim())}
            className="min-h-[40px] px-4 rounded-full text-xs font-bold bg-[var(--tl-accent,#38bdf8)] text-[var(--tl-accent-contrast,#0b0f19)] shrink-0"
          >
            {linkDetectedCta}
          </button>
        </div>
      )}

      {/* Stage 2: Instant 100% Local Suggestions */}
      {stage === 'typing' && suggestions.length > 0 && (
        <div
          className="rounded-xl border border-[var(--tl-border,rgba(148,163,184,0.18))] bg-[var(--tl-surface-elevated,#151e30)] p-1.5 space-y-0.5"
          aria-label={suggestionsTitle}
        >
          {suggestions.map((term) => (
            <div key={term} className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  onQueryChange(term);
                  onSubmit(term);
                  onStageChange('results');
                  inputRef.current?.blur();
                }}
                className="flex-1 min-h-[44px] px-3 rounded-lg flex items-center gap-2.5 text-sm text-left text-[var(--tl-text-primary,#f1f5f9)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
              >
                <Search size={14} className="text-[var(--tl-text-secondary,#94a3b8)] shrink-0" />
                <span className="truncate">{term}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  onQueryChange(term);
                  inputRef.current?.focus();
                }}
                aria-label={term}
                className="min-w-[44px] min-h-[44px] rounded-lg flex items-center justify-center text-[var(--tl-text-secondary,#94a3b8)] hover:bg-[var(--tl-surface-hover,rgba(148,163,184,0.12))]"
              >
                <ArrowUpLeft size={16} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
