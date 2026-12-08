import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Bookmark,
  Compass,
  Layers,
  Loader2,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import { translations } from '../../../i18n/translations';
import { renderSourceIcon } from './TimelineSourceBar';
import { SourceAvatar } from '../common/SourceAvatar';
import type { TimelineCreator } from './timelineModel';

export type TimelineNavDestination = 'for_you' | 'following' | 'explore' | 'library';

export interface TimelineRailSourceItem {
  id: string;
  name: string;
  count: number;
  supportsPortal: boolean;
}

export interface TimelineNavigationRailProps {
  isEn: boolean;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  activeDestination: TimelineNavDestination;
  onSelectDestination: (dest: TimelineNavDestination) => void;
  activeSource: string;
  sources: TimelineRailSourceItem[];
  onSelectSource: (sourceId: string) => void;
  onEnterPortalMode: (sourceId: string) => void;
  onIntegrateUrl?: (url: string) => Promise<unknown> | void;
  isIntegratingSource?: boolean;
  integrationFeedback?: string | null;
  creators?: TimelineCreator[];
  onSelectCreator?: (creatorId: string, trigger?: HTMLElement) => void;
}

const formatCompactCount = (count: number): string => {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(count);
};

export const TimelineNavigationRail: React.FC<TimelineNavigationRailProps> = ({
  isEn,
  collapsed,
  onToggleCollapsed,
  activeDestination,
  onSelectDestination,
  activeSource,
  sources,
  onSelectSource,
  onEnterPortalMode,
  onIntegrateUrl,
  isIntegratingSource = false,
  integrationFeedback,
  creators = [],
  onSelectCreator,
}) => {
  const tl = translations[isEn ? 'en-US' : 'pt-BR'].profileTimeline;
  const [sourceFilter, setSourceFilter] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const [creatorFilter, setCreatorFilter] = useState('');
  const [creatorFilterOpen, setCreatorFilterOpen] = useState(false);
  const creatorFilterInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (creatorFilterOpen && !collapsed) {
      creatorFilterInputRef.current?.focus();
    }
  }, [creatorFilterOpen, collapsed]);
  const [addOpen, setAddOpen] = useState(false);
  const [newUrl, setNewUrl] = useState('');
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const addInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (filterOpen && !collapsed) {
      filterInputRef.current?.focus();
    }
  }, [filterOpen, collapsed]);

  useEffect(() => {
    if (addOpen && !collapsed) {
      addInputRef.current?.focus();
    }
  }, [addOpen, collapsed]);

  const dedupedSources = useMemo(() => {
    const out: TimelineRailSourceItem[] = [];
    const seenIds = new Set<string>();
    const seenNames = new Set<string>();
    for (const s of sources) {
      const sid = (s.id || '').trim().toLowerCase();
      const sname = (s.name || '').trim().toLowerCase();
      if (!sid || sid === 'all' || seenIds.has(sid)) continue;
      if (sname && seenNames.has(sname)) continue;
      seenIds.add(sid);
      if (sname) seenNames.add(sname);
      out.push({ ...s, id: sid });
    }
    return out;
  }, [sources]);

  const filteredSources = useMemo(() => {
    const q = sourceFilter.trim().toLowerCase();
    if (!q) return dedupedSources;
    return dedupedSources.filter(
      (s) => s.name.toLowerCase().includes(q) || s.id.toLowerCase().includes(q),
    );
  }, [dedupedSources, sourceFilter]);

  const totalPostsCount = useMemo(
    () => dedupedSources.reduce((acc, s) => acc + Math.max(0, s.count || 0), 0),
    [dedupedSources],
  );

  const navItems: Array<{ id: TimelineNavDestination; label: string; icon: React.ReactNode }> = [
    { id: 'for_you', label: tl.navForYou, icon: <Sparkles size={15} aria-hidden="true" /> },
    { id: 'following', label: tl.navFollowing, icon: <Users size={15} aria-hidden="true" /> },
    { id: 'explore', label: tl.navExplore, icon: <Compass size={15} aria-hidden="true" /> },
    { id: 'library', label: tl.navLibrary, icon: <Bookmark size={15} aria-hidden="true" /> },
  ];

  const handleSubmitUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newUrl.trim();
    if (!clean || !onIntegrateUrl) return;
    const res = await onIntegrateUrl(clean);
    const failed = Boolean(res && typeof res === 'object' && 'ok' in (res as Record<string, unknown>) && (res as { ok?: boolean }).ok === false);
    if (!failed) {
      setNewUrl('');
      setAddOpen(false);
    }
  };

  return (
    <aside
      data-timeline-rail="true"
      data-collapsed={collapsed ? 'true' : 'false'}
      aria-label={isEn ? 'Timeline navigation' : 'Navegação da Timeline'}
      className={`tl-nav-rail ${collapsed ? 'tl-nav-rail--collapsed' : ''}`}
    >
      {/* Header + Collapse */}
      <div className="flex items-center justify-between gap-2 px-1 pb-2.5 shrink-0 border-b border-[var(--tl-border)]">
        {!collapsed && (
          <span className="text-[11px] font-extrabold uppercase tracking-[0.08em] text-[var(--tl-text-muted)] px-1.5">
            {tl.title}
          </span>
        )}
        <button
          type="button"
          data-timeline-rail-toggle="true"
          onClick={onToggleCollapsed}
          aria-label={collapsed ? tl.expandRail : tl.collapseRail}
          title={collapsed ? tl.expandRail : tl.collapseRail}
          className="tl-tier1 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-transparent text-[var(--tl-text-muted)] hover:border-[var(--tl-border)] hover:bg-[var(--tl-surface-elevated)] hover:text-[var(--tl-text-primary)] cursor-pointer transition-colors ml-auto"
        >
          {collapsed ? <PanelLeftOpen size={15} aria-hidden="true" /> : <PanelLeftClose size={15} aria-hidden="true" />}
        </button>
      </div>

      {/* Primary Destinations */}
      <nav className="flex flex-col gap-1 pt-2.5 shrink-0" aria-label={isEn ? 'Main destinations' : 'Destinos principais'}>
        {navItems.map((item) => {
          const isActive = activeDestination === item.id;
          return (
            <button
              key={item.id}
              type="button"
              data-timeline-nav-dest={item.id}
              aria-current={isActive ? 'page' : undefined}
              title={collapsed ? item.label : undefined}
              onClick={() => onSelectDestination(item.id)}
              className={`tl-tier1 h-9 w-full shrink-0 rounded-xl border px-2.5 text-[12.5px] font-semibold leading-tight inline-flex items-center ${
                collapsed ? 'justify-center' : 'justify-start gap-2.5'
              } cursor-pointer transition-colors ${
                isActive
                  ? 'border-[var(--tl-accent-border)] bg-[var(--tl-accent-soft)] text-[var(--tl-accent-text-strong)]'
                  : 'border-transparent text-[var(--tl-text-secondary)] hover:bg-[var(--tl-surface-elevated)] hover:text-[var(--tl-text-primary)]'
              }`}
            >
              <span className="shrink-0 inline-flex items-center justify-center">{item.icon}</span>
              {!collapsed && <span className="truncate">{item.label}</span>}
            </button>
          );
        })}
      </nav>

      {/* Your Sources (Single rail scroll, strictly right-aligned counts, hover-overlay portal action) */}
      <div className="pt-3 mt-3 border-t border-[var(--tl-border)] flex flex-col gap-1.5 shrink-0" data-timeline-rail-sources="true">
        <div className="flex items-center justify-between gap-1 px-1">
          {!collapsed && (
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="text-[10.5px] font-bold uppercase tracking-[0.08em] text-[var(--tl-text-muted)] truncate">
                {tl.yourSources}
              </span>
              <span className="tl-rail-header-count">{dedupedSources.length}</span>
            </div>
          )}
          <div className={`flex items-center gap-0.5 shrink-0 ${collapsed ? 'mx-auto' : ''}`}>
            {!collapsed && dedupedSources.length >= 4 && (
              <button
                type="button"
                aria-expanded={filterOpen || Boolean(sourceFilter)}
                aria-label={tl.filterSourcesPlaceholder}
                title={tl.filterSourcesPlaceholder}
                onClick={() => {
                  if (filterOpen || sourceFilter) {
                    setSourceFilter('');
                    setFilterOpen(false);
                  } else {
                    setFilterOpen(true);
                  }
                }}
                className={`tl-tier1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border transition-colors cursor-pointer ${
                  filterOpen || sourceFilter
                    ? 'border-[var(--tl-accent-border)] bg-[var(--tl-accent-soft)] text-[var(--tl-accent-text-strong)]'
                    : 'border-transparent text-[var(--tl-text-muted)] hover:border-[var(--tl-border)] hover:bg-[var(--tl-surface-elevated)] hover:text-[var(--tl-text-primary)]'
                }`}
              >
                <Search size={13} aria-hidden="true" />
              </button>
            )}
            {onIntegrateUrl && (
              <button
                type="button"
                data-timeline-rail-add-source="true"
                aria-expanded={addOpen}
                aria-label={tl.addSourceUrl}
                title={tl.addSourceUrl}
                onClick={() => setAddOpen((prev) => !prev)}
                className={`tl-tier1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border transition-colors cursor-pointer ${
                  addOpen
                    ? 'border-[var(--tl-accent-border)] bg-[var(--tl-accent-soft)] text-[var(--tl-accent-text-strong)]'
                    : 'border-transparent text-[var(--tl-text-muted)] hover:border-[var(--tl-border)] hover:bg-[var(--tl-surface-elevated)] hover:text-[var(--tl-text-primary)]'
                }`}
              >
                {addOpen ? <X size={13} aria-hidden="true" /> : <Plus size={13} aria-hidden="true" />}
              </button>
            )}
          </div>
        </div>

        {addOpen && !collapsed && onIntegrateUrl && (
          <form onSubmit={(e) => void handleSubmitUrl(e)} noValidate className="flex flex-col gap-1.5 px-1 pb-1">
            <input
              ref={addInputRef}
              type="text"
              inputMode="url"
              value={newUrl}
              onChange={(e) => setNewUrl(e.target.value)}
              placeholder={tl.addSourcePlaceholder}
              aria-label={tl.addSourceUrl}
              className="h-8 w-full rounded-lg border border-[var(--tl-border)] bg-[var(--tl-bg)] px-2.5 text-xs text-[var(--tl-text-primary)] placeholder:text-[var(--tl-text-muted)] focus:border-[var(--tl-accent-border)] focus:outline-none"
            />
            <button
              type="submit"
              disabled={isIntegratingSource || !newUrl.trim()}
              className="h-8 w-full rounded-lg bg-[var(--tl-accent)] text-[var(--tl-accent-contrast)] text-xs font-semibold leading-tight inline-flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer"
            >
              {isIntegratingSource ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}
              <span>{tl.integrateButton}</span>
            </button>
            {integrationFeedback && (
              <p className="text-[11px] text-[var(--tl-accent-text)] leading-snug">{integrationFeedback}</p>
            )}
          </form>
        )}

        {!collapsed && (filterOpen || Boolean(sourceFilter)) && (
          <div className="relative px-1 pb-0.5">
            <Search size={12} aria-hidden="true" className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--tl-text-muted)] pointer-events-none" />
            <input
              ref={filterInputRef}
              type="search"
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setSourceFilter('');
                  setFilterOpen(false);
                }
              }}
              placeholder={tl.filterSourcesPlaceholder}
              aria-label={tl.filterSourcesPlaceholder}
              className="h-8 w-full rounded-lg border border-[var(--tl-accent-border)] bg-[var(--tl-bg)] pl-7 pr-7 text-xs text-[var(--tl-text-primary)] placeholder:text-[var(--tl-text-muted)] focus:outline-none transition-colors"
            />
            {sourceFilter && (
              <button
                type="button"
                onClick={() => setSourceFilter('')}
                aria-label={isEn ? 'Clear filter' : 'Limpar filtro'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 inline-flex h-5 w-5 items-center justify-center rounded-full text-[var(--tl-text-muted)] hover:text-[var(--tl-text-primary)] cursor-pointer"
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        <div className="flex flex-col gap-0.5">
          <button
            type="button"
            data-timeline-rail-source="all"
            aria-pressed={activeSource === 'all'}
            title={collapsed ? tl.allSources : (totalPostsCount > 0 ? `${tl.allSources} (${totalPostsCount})` : tl.allSources)}
            onClick={() => onSelectSource('all')}
            className={`tl-tier1 h-9 w-full shrink-0 rounded-xl border px-2.5 text-[12.5px] font-semibold leading-tight inline-flex items-center ${
              collapsed ? 'justify-center' : 'justify-between gap-2'
            } cursor-pointer transition-colors ${
              activeSource === 'all'
                ? 'border-[var(--tl-accent-border)] bg-[var(--tl-accent-soft)] text-[var(--tl-accent-text-strong)]'
                : 'border-transparent text-[var(--tl-text-secondary)] hover:bg-[var(--tl-surface-elevated)] hover:text-[var(--tl-text-primary)]'
            }`}
          >
            <span className="inline-flex items-center gap-2.5 min-w-0">
              <Layers size={15} className="shrink-0" aria-hidden="true" />
              {!collapsed && <span className="truncate">{tl.allSources}</span>}
            </span>
            {!collapsed && totalPostsCount > 0 && (
              <span
                className={`tl-rail-count ${activeSource === 'all' ? 'tl-rail-count--active' : ''}`}
                title={String(totalPostsCount)}
              >
                {formatCompactCount(totalPostsCount)}
              </span>
            )}
          </button>

          {filteredSources.map((src) => {
            const isSelected = activeSource.toLowerCase() === src.id;
            return (
              <div key={src.id} className="group relative flex items-center min-w-0 shrink-0">
                <button
                  type="button"
                  data-timeline-rail-source={src.id}
                  aria-pressed={isSelected}
                  title={collapsed ? src.name : (src.count > 0 ? `${src.name} (${src.count})` : src.name)}
                  onClick={() => onSelectSource(src.id)}
                  className={`tl-tier1 h-9 w-full shrink-0 min-w-0 rounded-xl border px-2.5 text-[12.5px] font-medium leading-tight inline-flex items-center ${
                    collapsed ? 'justify-center' : 'justify-between gap-2'
                  } cursor-pointer transition-colors ${
                    isSelected
                      ? 'border-[var(--tl-accent-border)] bg-[var(--tl-accent-soft)] text-[var(--tl-accent-text-strong)] font-semibold'
                      : 'border-transparent text-[var(--tl-text-secondary)] hover:bg-[var(--tl-surface-elevated)] hover:text-[var(--tl-text-primary)]'
                  }`}
                >
                  <span className="inline-flex items-center gap-2.5 min-w-0">
                    <span className="shrink-0 inline-flex items-center justify-center w-4 h-4">
                      {renderSourceIcon(src.id, 15)}
                    </span>
                    {!collapsed && <span className="truncate">{src.name}</span>}
                  </span>
                  {!collapsed && src.count > 0 && (
                    <span
                      className={`tl-rail-count ${isSelected ? 'tl-rail-count--active' : ''} ${
                        src.supportsPortal ? 'group-hover:opacity-0 group-focus-within:opacity-0 transition-opacity' : ''
                      }`}
                      title={String(src.count)}
                    >
                      {formatCompactCount(src.count)}
                    </span>
                  )}
                </button>
                {src.supportsPortal && !collapsed && (
                  <button
                    type="button"
                    data-timeline-rail-portal={src.id}
                    aria-label={tl.exploreSourceCta.replace('{source}', src.name)}
                    title={tl.exploreSourceCta.replace('{source}', src.name)}
                    onClick={(e) => {
                      e.stopPropagation();
                      onEnterPortalMode(src.id);
                    }}
                    className="tl-tier1 absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[var(--tl-border)] bg-[var(--tl-surface-elevated)] text-[var(--tl-text-secondary)] opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto hover:border-[var(--tl-accent-border)] hover:text-[var(--tl-accent-text-strong)] cursor-pointer transition-opacity"
                  >
                    <ArrowUpRight size={13} aria-hidden="true" />
                  </button>
                )}
              </div>
            );
          })}

          {!collapsed && sourceFilter.trim() && filteredSources.length === 0 && (
            <p className="px-2.5 py-2 text-[11px] text-[var(--tl-text-muted)]">
              {isEn ? 'No matching sources' : 'Nenhuma fonte encontrada'}
            </p>
          )}
        </div>
      </div>

      {/* Followed Creators (Full scrollable list, optional quick filter, multi-site disambiguation) */}
      {creators.length > 0 && onSelectCreator && (() => {
        const qCreator = creatorFilter.trim().toLowerCase();
        const filteredCreators = qCreator
          ? creators.filter((c) =>
              (c.name || '').toLowerCase().includes(qCreator) ||
              (c.handle || '').toLowerCase().includes(qCreator) ||
              (c.site || '').toLowerCase().includes(qCreator),
            )
          : creators;
        const nameCounts = new Map<string, number>();
        for (const c of creators) {
          const k = (c.name || '').trim().toLowerCase();
          if (k) nameCounts.set(k, (nameCounts.get(k) || 0) + 1);
        }
        return (
          <div className="pt-3 mt-3 pb-3 border-t border-[var(--tl-border)] flex flex-col gap-1.5 shrink-0" data-timeline-rail-creators="true">
            {!collapsed && (
              <div className="flex items-center justify-between gap-1 px-1">
                <span className="text-[10.5px] font-bold uppercase tracking-[0.08em] text-[var(--tl-text-muted)] truncate">
                  {tl.pinnedCreators}
                </span>
                <div className="flex items-center gap-1 shrink-0">
                  {creators.length >= 8 && (
                    <button
                      type="button"
                      aria-expanded={creatorFilterOpen || Boolean(creatorFilter)}
                      aria-label={isEn ? 'Filter creators' : 'Filtrar criadores'}
                      title={isEn ? 'Filter creators' : 'Filtrar criadores'}
                      onClick={() => {
                        if (creatorFilterOpen || creatorFilter) {
                          setCreatorFilter('');
                          setCreatorFilterOpen(false);
                        } else {
                          setCreatorFilterOpen(true);
                        }
                      }}
                      className={`tl-tier1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border transition-colors cursor-pointer ${
                        creatorFilterOpen || creatorFilter
                          ? 'border-[var(--tl-accent-border)] bg-[var(--tl-accent-soft)] text-[var(--tl-accent-text-strong)]'
                          : 'border-transparent text-[var(--tl-text-muted)] hover:border-[var(--tl-border)] hover:bg-[var(--tl-surface-elevated)] hover:text-[var(--tl-text-primary)]'
                      }`}
                    >
                      <Search size={12} aria-hidden="true" />
                    </button>
                  )}
                  <span className="tl-rail-header-count">
                    {qCreator ? `${filteredCreators.length}/${creators.length}` : creators.length}
                  </span>
                </div>
              </div>
            )}
            {!collapsed && (creatorFilterOpen || creatorFilter) && (
              <div className="relative px-1 pb-0.5">
                <input
                  ref={creatorFilterInputRef}
                  type="text"
                  value={creatorFilter}
                  onChange={(e) => setCreatorFilter(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setCreatorFilter('');
                      setCreatorFilterOpen(false);
                    }
                  }}
                  placeholder={isEn ? 'Filter creators...' : 'Filtrar criadores...'}
                  aria-label={isEn ? 'Filter creators' : 'Filtrar criadores'}
                  className="h-7 w-full rounded-lg border border-[var(--tl-border)] bg-[var(--tl-bg)] pl-2.5 pr-7 text-xs text-[var(--tl-text-primary)] placeholder:text-[var(--tl-text-muted)] focus:border-[var(--tl-accent-border)] focus-visible:ring-1 focus-visible:ring-[var(--tl-accent-border)] focus:outline-none"
                />
                {creatorFilter && (
                  <button
                    type="button"
                    aria-label={isEn ? 'Clear filter' : 'Limpar filtro'}
                    onClick={() => setCreatorFilter('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 inline-flex h-5 w-5 items-center justify-center rounded text-[var(--tl-text-muted)] hover:text-[var(--tl-text-primary)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--tl-accent-border)] cursor-pointer"
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                )}
              </div>
            )}
            <div className="flex flex-col gap-0.5">
              {filteredCreators.map((creator) => {
                const hasValidAv = Boolean(
                  creator.avatar && !creator.avatar.startsWith('data:image/gif') && creator.avatar.length > 16,
                );
                const isMultiSiteName = (nameCounts.get((creator.name || '').trim().toLowerCase()) || 0) > 1;
                const siteHint = (creator.site || '').trim();
                const buttonTitle = collapsed
                  ? (siteHint ? `${creator.name} (${siteHint})` : creator.name)
                  : (isMultiSiteName && siteHint ? `${creator.name} · ${siteHint}` : undefined);
                return (
                  <button
                    key={creator.id}
                    type="button"
                    title={buttonTitle}
                    aria-label={collapsed ? (buttonTitle || creator.name) : undefined}
                    onClick={(e) => onSelectCreator(creator.id, e.currentTarget)}
                    className={`tl-tier1 h-9 w-full shrink-0 rounded-xl border border-transparent px-2 text-[12.5px] font-medium leading-tight text-[var(--tl-text-secondary)] hover:bg-[var(--tl-surface-elevated)] hover:text-[var(--tl-text-primary)] inline-flex items-center ${
                      collapsed ? 'justify-center' : 'justify-start gap-2.5'
                    } cursor-pointer transition-colors`}
                  >
                    <span className="h-6 w-6 rounded-full overflow-hidden shrink-0 bg-[var(--tl-surface-elevated)] ring-1 ring-white/10">
                      <SourceAvatar
                        name={creator.name}
                        src={hasValidAv ? creator.avatar : null}
                        profileUrl={creator.profileUrl}
                        alt=""
                        className="h-full w-full object-cover"
                      />
                    </span>
                    {!collapsed && (
                      <span className="min-w-0 flex-1 flex items-center justify-between gap-1.5">
                        <span className="truncate">{creator.name}</span>
                        {isMultiSiteName && siteHint && (
                          <span className="shrink-0 text-[10px] font-medium text-[var(--tl-text-muted)] uppercase">
                            {siteHint}
                          </span>
                        )}
                      </span>
                    )}
                  </button>
                );
              })}
              {!collapsed && qCreator && filteredCreators.length === 0 && (
                <p className="px-2.5 py-2 text-[11px] text-[var(--tl-text-muted)]">
                  {isEn ? 'No matching creators' : 'Nenhum criador encontrado'}
                </p>
              )}
            </div>
          </div>
        );
      })()}
    </aside>
  );
};
