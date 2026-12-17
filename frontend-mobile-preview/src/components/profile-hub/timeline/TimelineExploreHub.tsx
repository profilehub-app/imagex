import React, { useMemo, useState } from 'react';
import { Compass, Layers, Loader2, Plus } from 'lucide-react';
import { translations } from '../../../i18n/translations';
import { renderSourceIcon } from './TimelineSourceBar';
import { getSourceCapabilities } from './timelineSourceCapabilities';

export interface TimelineExploreSourceEntry {
  id: string;
  name: string;
  itemCount?: number;
}

export interface TimelineExploreHubProps {
  isEn: boolean;
  sources: TimelineExploreSourceEntry[];
  onEnterPortalMode: (sourceId: string, initialDirectoryKind?: string | null) => void;
  onIntegrateUrl?: (url: string) => Promise<unknown> | void;
  isIntegratingSource?: boolean;
}

export const TimelineExploreHub: React.FC<TimelineExploreHubProps> = ({
  isEn,
  sources,
  onEnterPortalMode,
  onIntegrateUrl,
  isIntegratingSource = false,
}) => {
  const tl = translations[isEn ? 'en-US' : 'pt-BR'].profileTimeline;
  const tb = (translations[isEn ? 'en-US' : 'pt-BR'] as Record<string, Record<string, string>>).timelineBrowse || {};
  const [urlInput, setUrlInput] = useState('');

  const enrichedGroups = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{
      id: string;
      name: string;
      archetype: string;
      directoryKinds: string[];
      itemCount: number;
    }> = [];
    for (const s of sources) {
      const sid = (s.id || '').trim().toLowerCase();
      if (!sid || sid === 'all' || seen.has(sid)) continue;
      seen.add(sid);
      const caps = getSourceCapabilities(sid);
      list.push({
        id: sid,
        name: s.name,
        archetype: caps.archetype,
        directoryKinds: caps.directoryKinds || [],
        itemCount: s.itemCount || 0,
      });
    }
    return list;
  }, [sources]);

  const dirLabel = (kind: string): string => {
    if (kind === 'categories') return tb.dirCategories || (isEn ? 'Categories' : 'Categorias');
    if (kind === 'artists') return tb.dirArtists || (isEn ? 'Artists' : 'Artistas');
    if (kind === 'channels') return tb.dirChannels || (isEn ? 'Channels' : 'Canais');
    if (kind === 'tags') return tb.dirTags || 'Tags';
    return tb.dirBoards || (isEn ? 'Boards' : 'Fóruns');
  };

  return (
    <section
      data-timeline-explore-hub="true"
      aria-label={tl.exploreHubTitle}
      className="space-y-4 w-full max-w-[1200px] mx-auto"
    >
      <div className="rounded-2xl border border-[var(--tl-border)] bg-[var(--tl-surface)] p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1 min-w-0">
          <div className="inline-flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-[var(--tl-accent-text)]">
            <Compass size={15} aria-hidden="true" />
            <span>{tl.portalModeBadge}</span>
          </div>
          <h2 className="text-lg sm:text-xl font-extrabold text-[var(--tl-text-primary)]">{tl.exploreHubTitle}</h2>
          <p className="text-xs sm:text-sm text-[var(--tl-text-muted)]">{tl.exploreHubSubtitle}</p>
        </div>

        {onIntegrateUrl && (
          <form
            noValidate
            className="flex items-center gap-2 w-full sm:w-auto"
            onSubmit={(e) => {
              e.preventDefault();
              const clean = urlInput.trim();
              if (!clean) return;
              void onIntegrateUrl(clean);
              setUrlInput('');
            }}
          >
            <input
              type="text"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder={tl.addSourcePlaceholder}
              aria-label={tl.addSourceUrl}
              className="h-9 flex-1 sm:w-64 rounded-xl border border-[var(--tl-border)] bg-[var(--tl-bg)] px-3 text-xs text-[var(--tl-text-primary)] placeholder:text-[var(--tl-text-muted)] focus:border-[var(--tl-accent-border)] focus:outline-none"
            />
            <button
              type="submit"
              disabled={isIntegratingSource || !urlInput.trim()}
              className="h-9 px-3.5 rounded-xl bg-[var(--tl-accent)] text-[var(--tl-accent-contrast)] text-xs font-semibold leading-tight inline-flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer shrink-0"
            >
              {isIntegratingSource ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
              <span>{tl.integrateButton}</span>
            </button>
          </form>
        )}
      </div>

      {enrichedGroups.length === 0 ? (
        <div
          data-explore-empty="true"
          className="rounded-2xl border border-dashed border-[var(--tl-border-strong)] bg-[var(--tl-surface)] p-8 text-center flex flex-col items-center gap-2.5"
        >
          <div className="h-11 w-11 rounded-2xl bg-[var(--tl-accent-soft)] border border-[var(--tl-accent-border)] text-[var(--tl-accent-text-strong)] inline-flex items-center justify-center">
            <Layers size={20} aria-hidden="true" />
          </div>
          <h3 className="text-sm font-bold text-[var(--tl-text-primary)]">{tl.exploreEmptyTitle}</h3>
          <p className="text-xs text-[var(--tl-text-muted)] max-w-md">{tl.exploreEmptyDesc}</p>
        </div>
      ) : (
        <div className="tl-explore-grid grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
          {enrichedGroups.map((src) => (
            <div
              key={src.id}
              data-explore-source-card={src.id}
              className="rounded-2xl border border-[var(--tl-border)] bg-[var(--tl-surface)] p-4 flex flex-col justify-between gap-3.5 hover:border-[var(--tl-accent-border)] transition-colors"
            >
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="h-9 w-9 rounded-xl border border-[var(--tl-border)] bg-[var(--tl-surface-elevated)] inline-flex items-center justify-center shrink-0">
                    {renderSourceIcon(src.id, 18)}
                  </span>
                  <div className="min-w-0">
                    <div className="text-sm font-bold text-[var(--tl-text-primary)] truncate">{src.name}</div>
                    <div className="text-[11px] text-[var(--tl-text-muted)] uppercase tracking-wide">
                      {src.archetype.replace('_', ' ')}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  data-explore-enter-portal={src.id}
                  onClick={() => onEnterPortalMode(src.id, null)}
                  className="h-8 px-3 rounded-lg bg-[var(--tl-accent-soft)] border border-[var(--tl-accent-border)] text-[var(--tl-accent-text-strong)] text-xs font-semibold leading-tight inline-flex items-center justify-center shrink-0 hover:bg-[var(--tl-accent)] hover:text-[var(--tl-accent-contrast)] transition-colors cursor-pointer"
                >
                  {tb.discoverTab || (isEn ? 'Discover' : 'Descobrir')}
                </button>
              </div>

              {src.directoryKinds.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {src.directoryKinds.map((dirKind) => (
                    <button
                      key={`${src.id}:${dirKind}`}
                      type="button"
                      data-explore-shortcut={`${src.id}:${dirKind}`}
                      onClick={() => onEnterPortalMode(src.id, dirKind)}
                      className="h-7 px-2.5 rounded-full border border-[var(--tl-border)] bg-[var(--tl-surface-elevated)] text-[11px] font-medium leading-tight text-[var(--tl-text-secondary)] hover:border-[var(--tl-accent-border)] hover:text-[var(--tl-text-primary)] inline-flex items-center justify-center cursor-pointer transition-colors"
                    >
                      {dirLabel(dirKind)}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
