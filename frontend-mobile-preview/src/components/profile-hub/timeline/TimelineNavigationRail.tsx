import React, { useMemo, useState } from 'react';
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
  const [addOpen, setAddOpen] = useState(false);
  const [newUrl, setNewUrl] = useState('');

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
    { id: 'for_you', label: tl.navForYou, icon: <Sparkles size={16} aria-hidden="true" /> },
    { id: 'following', label: tl.navFollowing, icon: <Users size={16} aria-hidden="true" /> },
    { id: 'explore', label: tl.navExplore, icon: <Compass size={16} aria-hidden="true" /> },
    { id: 'library', label: tl.navLibrary, icon: <Bookmark size={16} aria-hidden="true" /> },
  ];

  const handleSubmitUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newUrl.trim();
    if (!clean || !onIntegrateUrl) return;
    await onIntegrateUrl(clean);
    setNewUrl('');
    setAddOpen(false);
  };

  return (
    <aside
      data-timeline-rail="true"
      data-collapsed={collapsed ? 'true' : 'false'}
      aria-label={isEn ? 'Timeline navigation' : 'Navegação da Timeline'}
      className={`tl-nav-rail ${collapsed ? 'tl-nav-rail--collapsed' : ''}`}
    >
      {/* Header + Collapse */}
      <div className="flex items-center justify-between gap-2 px-1 pb-2 border-b border-[var(--tl-border)]">
        {!collapsed && (
          <span className="text-xs font-extrabold uppercase tracking-wider text-[var(--tl-text-muted)] px-1.5">
            {tl.title}
          </span>
        )}
        <button
          type="button"
          data-timeline-rail-toggle="true"
          onClick={onToggleCollapsed}
          aria-label={collapsed ? tl.expandRail : tl.collapseRail}
          title={collapsed ? tl.expandRail : tl.collapseRail}
          className="tl-tier1 inline-flex h-8 w-8 items-center justify-center rounded-lg border border-transparent text-[var(--tl-text-muted)] hover:border-[var(--tl-border)] hover:bg-[var(--tl-surface-elevated)] hover:text-[var(--tl-text-primary)] cursor-pointer transition-colors ml-auto"
        >
          {collapsed ? <PanelLeftOpen size={16} aria-hidden="true" /> : <PanelLeftClose size={16} aria-hidden="true" />}
        </button>
      </div>

      {/* Primary Destinations */}
      <nav className="flex flex-col gap-1 pt-2" aria-label={isEn ? 'Main destinations' : 'Destinos principais'}>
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
              className={`tl-tier1 h-9 w-full rounded-xl border px-2.5 text-xs font-semibold leading-tight inline-flex items-center ${
                collapsed ? 'justify-center' : 'justify-start gap-2.5'
              } cursor-pointer transition-colors ${
                isActive
                  ? 'border-[var(--tl-accent-border)] bg-[var(--tl-accent-soft)] text-[var(--tl-accent-text-strong)]'
                  : 'border-transparent text-[var(--tl-text-secondary)] hover:bg-[var(--tl-surface-elevated)] hover:text-[var(--tl-text-primary)]'
              }`}
            >
              {item.icon}
              {!collapsed && <span className="truncate">{item.label}</span>}
            </button>
          );
        })}
      </nav>

      {/* Your Sources (Click = filter feed ONLY; Portal icon = explicit enter Portal mode) */}
      <div className="pt-3 mt-2 border-t border-[var(--tl-border)] flex flex-col gap-2" data-timeline-rail-sources="true">
        <div className="flex items-center justify-between gap-1 px-1">
          {!collapsed && (
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-muted)] truncate">
                {tl.yourSources}
              </span>
              <span className="text-[11px] font-mono text-[var(--tl-text-muted)]">{dedupedSources.length}</span>
            </div>
          )}
          {onIntegrateUrl && (
            <button
              type="button"
              data-timeline-rail-add-source="true"
              aria-label={tl.addSourceUrl}
              title={tl.addSourceUrl}
              onClick={() => setAddOpen((prev) => !prev)}
              className={`inline-flex h-7 w-7 items-center justify-center rounded-lg border border-transparent text-[var(--tl-text-muted)] hover:border-[var(--tl-border)] hover:bg-[var(--tl-surface-elevated)] hover:text-[var(--tl-text-primary)] cursor-pointer transition-colors ${
                collapsed ? 'mx-auto' : ''
              }`}
            >
              {addOpen ? <X size={14} aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}
            </button>
          )}
        </div>

        {addOpen && !collapsed && onIntegrateUrl && (
          <form onSubmit={(e) => void handleSubmitUrl(e)} className="flex flex-col gap-1.5 px-1">
            <input
              type="url"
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

        {!collapsed && dedupedSources.length >= 5 && (
          <div className="relative px-1">
            <Search size={12} aria-hidden="true" className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--tl-text-muted)] pointer-events-none" />
            <input
              type="search"
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value)}
              placeholder={tl.filterSourcesPlaceholder}
              aria-label={tl.filterSourcesPlaceholder}
              className="h-8 w-full rounded-lg border border-transparent bg-[var(--tl-surface-elevated)] pl-7 pr-2 text-xs text-[var(--tl-text-primary)] placeholder:text-[var(--tl-text-muted)] focus:border-[var(--tl-accent-border)] focus:bg-[var(--tl-bg)] focus:outline-none transition-colors"
            />
          </div>
        )}

        <div className="flex flex-col gap-0.5 max-h-[260px] overflow-y-auto pr-0.5">
          <button
            type="button"
            data-timeline-rail-source="all"
            aria-pressed={activeSource === 'all'}
            title={collapsed ? tl.allSources : undefined}
            onClick={() => onSelectSource('all')}
            className={`tl-tier1 h-9 w-full rounded-xl border px-2 text-xs font-semibold leading-tight inline-flex items-center ${
              collapsed ? 'justify-center' : 'justify-between gap-2'
            } cursor-pointer transition-colors ${
              activeSource === 'all'
                ? 'border-[var(--tl-accent-border)] bg-[var(--tl-accent-soft)] text-[var(--tl-accent-text-strong)]'
                : 'border-transparent text-[var(--tl-text-secondary)] hover:bg-[var(--tl-surface-elevated)] hover:text-[var(--tl-text-primary)]'
            }`}
          >
            <span className="inline-flex items-center gap-2 min-w-0">
              <Layers size={15} className="shrink-0" aria-hidden="true" />
              {!collapsed && <span className="truncate">{tl.allSources}</span>}
            </span>
            {!collapsed && totalPostsCount > 0 && (
              <span className="text-[11px] font-mono tabular-nums opacity-75 shrink-0">{totalPostsCount}</span>
            )}
          </button>

          {filteredSources.map((src) => {
            const isSelected = activeSource.toLowerCase() === src.id;
            return (
              <div key={src.id} className="group flex items-center gap-0.5 min-w-0">
                <button
                  type="button"
                  data-timeline-rail-source={src.id}
                  aria-pressed={isSelected}
                  title={collapsed ? src.name : undefined}
                  onClick={() => onSelectSource(src.id)}
                  className={`tl-tier1 h-9 flex-1 min-w-0 rounded-xl border px-2 text-xs font-medium leading-tight inline-flex items-center ${
                    collapsed ? 'justify-center' : 'justify-between gap-2'
                  } cursor-pointer transition-colors ${
                    isSelected
                      ? 'border-[var(--tl-accent-border)] bg-[var(--tl-accent-soft)] text-[var(--tl-accent-text-strong)]'
                      : 'border-transparent text-[var(--tl-text-secondary)] hover:bg-[var(--tl-surface-elevated)] hover:text-[var(--tl-text-primary)]'
                  }`}
                >
                  <span className="inline-flex items-center gap-2 min-w-0">
                    <span className="shrink-0 inline-flex items-center justify-center">{renderSourceIcon(src.id, 15)}</span>
                    {!collapsed && <span className="truncate">{src.name}</span>}
                  </span>
                  {!collapsed && src.count > 0 && (
                    <span className="text-[11px] font-mono tabular-nums opacity-70 shrink-0">{src.count}</span>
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
                    className="tl-tier1 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-transparent text-[var(--tl-text-muted)] opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 hover:border-[var(--tl-accent-border)] hover:bg-[var(--tl-surface-elevated)] hover:text-[var(--tl-accent-text-strong)] cursor-pointer transition-opacity"
                  >
                    <ArrowUpRight size={13} aria-hidden="true" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Pinned Creators */}
      {creators.length > 0 && onSelectCreator && (
        <div className="pt-3 mt-1 border-t border-[var(--tl-border)] flex flex-col gap-1.5" data-timeline-rail-creators="true">
          {!collapsed && (
            <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--tl-text-muted)] px-1 truncate">
              {tl.pinnedCreators}
            </span>
          )}
          <div className="flex flex-col gap-0.5 max-h-[200px] overflow-y-auto pr-0.5">
            {creators.slice(0, 8).map((creator) => {
              const hasValidAv = Boolean(
                creator.avatar && !creator.avatar.startsWith('data:image/gif') && creator.avatar.length > 16,
              );
              return (
                <button
                  key={creator.id}
                  type="button"
                  title={collapsed ? creator.name : undefined}
                  onClick={(e) => onSelectCreator(creator.id, e.currentTarget)}
                  className={`tl-tier1 h-9 w-full rounded-xl border border-transparent px-2 text-xs font-medium leading-tight text-[var(--tl-text-secondary)] hover:bg-[var(--tl-surface-elevated)] hover:text-[var(--tl-text-primary)] inline-flex items-center ${
                    collapsed ? 'justify-center' : 'justify-start gap-2'
                  } cursor-pointer transition-colors`}
                >
                  <span className="h-6 w-6 rounded-full overflow-hidden shrink-0 bg-[var(--tl-surface-elevated)]">
                    <SourceAvatar
                      name={creator.name}
                      src={hasValidAv ? creator.avatar : null}
                      profileUrl={creator.profileUrl}
                      alt=""
                      className="h-full w-full object-cover"
                    />
                  </span>
                  {!collapsed && <span className="truncate">{creator.name}</span>}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </aside>
  );
};
