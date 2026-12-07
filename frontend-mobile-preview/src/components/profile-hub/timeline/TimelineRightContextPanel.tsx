import React, { useMemo } from 'react';
import { Compass, RotateCcw, Sparkles, Users } from 'lucide-react';
import { translations } from '../../../i18n/translations';
import { SourceAvatar } from '../common/SourceAvatar';
import type { TimelineCreator, TimelinePost } from './timelineModel';
import type { TimelineNavDestination } from './TimelineNavigationRail';
import { getTimelineSourceDisplayName, type TimelineSource } from './timelineSourceNavigation';

export interface TimelineRightContextPanelProps {
  isEn: boolean;
  creators: TimelineCreator[];
  posts: TimelinePost[];
  activeSource: TimelineSource;
  navDestination: TimelineNavDestination;
  isVisualBrowseSource: boolean;
  onSelectCreator: (creatorId: string, trigger?: HTMLElement) => void;
  onSelectDestination: (dest: TimelineNavDestination) => void;
  onEnterPortalMode?: (sourceId: string) => void;
  onResetAlgorithm?: () => void;
}

export const TimelineRightContextPanel: React.FC<TimelineRightContextPanelProps> = ({
  isEn,
  creators,
  posts,
  activeSource,
  navDestination,
  isVisualBrowseSource,
  onSelectCreator,
  onSelectDestination,
  onEnterPortalMode,
  onResetAlgorithm,
}) => {
  const tl = translations[isEn ? 'en-US' : 'pt-BR'].profileTimeline;

  const creatorStats = useMemo(() => {
    const counts = new Map<string, number>();
    for (const post of posts) {
      if (!post.creatorId) continue;
      counts.set(post.creatorId, (counts.get(post.creatorId) || 0) + 1);
    }
    return creators.slice(0, 8).map((c) => ({
      creator: c,
      count: counts.get(c.id) || 0,
    }));
  }, [creators, posts]);

  const mediaBreakdown = useMemo(() => {
    let videos = 0;
    let albums = 0;
    let textPosts = 0;
    for (const p of posts) {
      if (p.type === 'video' || p.type === 'playlist') videos += 1;
      else if (p.type === 'album' || p.type === 'photo_grid' || p.type === 'gif') albums += 1;
      else textPosts += 1;
    }
    return { videos, albums, textPosts };
  }, [posts]);

  const sourceLabel =
    activeSource === 'all'
      ? tl.allSources
      : getTimelineSourceDisplayName(activeSource, isEn ? 'en' : 'pt');

  return (
    <aside
      data-timeline-right-panel="true"
      aria-label={isEn ? 'Timeline insights & creators' : 'Destaques e criadores'}
      className="tl-right-context-panel"
    >
      {/* Featured / Active Creators */}
      {creatorStats.length > 0 && (
        <section className="tl-right-panel-section">
          <div className="flex items-center justify-between gap-2 pb-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--tl-text-muted)]">
              {tl.featuredCreators}
            </h3>
            <span className="text-[11px] font-mono tabular-nums text-[var(--tl-text-muted)]">
              {creators.length}
            </span>
          </div>
          <div className="flex flex-col gap-1">
            {creatorStats.map(({ creator, count }) => (
              <button
                key={creator.id}
                type="button"
                data-right-panel-creator={creator.id}
                onClick={(e) => onSelectCreator(creator.id, e.currentTarget)}
                className="tl-tier1 flex h-10 w-full items-center gap-2.5 rounded-xl border border-transparent px-2 text-left hover:bg-[var(--tl-surface-elevated)] hover:border-[var(--tl-border)] transition-colors cursor-pointer"
              >
                <span className="h-7 w-7 rounded-full overflow-hidden bg-[var(--tl-surface-elevated)] shrink-0">
                  <SourceAvatar
                    name={creator.name}
                    src={
                      creator.avatar && !creator.avatar.startsWith('data:image/gif') && creator.avatar.length > 40
                        ? creator.avatar
                        : null
                    }
                    profileUrl={creator.profileUrl}
                    alt=""
                    className="h-full w-full object-cover"
                  />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-semibold text-[var(--tl-text-primary)]">
                    {creator.name}
                  </span>
                  {creator.handle && (
                    <span className="block truncate text-[11px] text-[var(--tl-text-muted)]">
                      {creator.handle.startsWith('@') ? creator.handle : `@${creator.handle}`}
                    </span>
                  )}
                </span>
                {count > 0 && (
                  <span className="text-[11px] font-mono tabular-nums text-[var(--tl-text-muted)] shrink-0">
                    {count}
                  </span>
                )}
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Active Source Snapshot */}
      <section className="tl-right-panel-section">
        <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--tl-text-muted)] pb-2">
          {tl.feedSnapshot}
        </h3>
        <div className="rounded-xl bg-[var(--tl-surface-elevated)] p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-[var(--tl-text-primary)] truncate">{sourceLabel}</span>
            <span className="font-mono tabular-nums text-[var(--tl-accent-text-strong)]">
              {posts.length.toLocaleString(isEn ? 'en-US' : 'pt-BR')}
            </span>
          </div>
          <div className="grid grid-cols-3 gap-1.5 text-center">
            <div className="rounded-lg bg-[var(--tl-surface)] px-2 py-1.5">
              <span className="block text-xs font-bold tabular-nums text-[var(--tl-text-primary)]">
                {mediaBreakdown.videos}
              </span>
              <span className="block text-[10px] text-[var(--tl-text-muted)] truncate">{tl.mediaVideos}</span>
            </div>
            <div className="rounded-lg bg-[var(--tl-surface)] px-2 py-1.5">
              <span className="block text-xs font-bold tabular-nums text-[var(--tl-text-primary)]">
                {mediaBreakdown.albums}
              </span>
              <span className="block text-[10px] text-[var(--tl-text-muted)] truncate">{tl.mediaAlbums}</span>
            </div>
            <div className="rounded-lg bg-[var(--tl-surface)] px-2 py-1.5">
              <span className="block text-xs font-bold tabular-nums text-[var(--tl-text-primary)]">
                {mediaBreakdown.textPosts}
              </span>
              <span className="block text-[10px] text-[var(--tl-text-muted)] truncate">{tl.mediaPosts}</span>
            </div>
          </div>
          {activeSource !== 'all' && isVisualBrowseSource && onEnterPortalMode && (
            <button
              type="button"
              onClick={() => onEnterPortalMode(activeSource)}
              className="tl-tier1 h-9 w-full rounded-lg border border-[var(--tl-accent-border)] bg-[var(--tl-accent-soft)] text-xs font-semibold text-[var(--tl-accent-text-strong)] inline-flex items-center justify-center gap-1.5 hover:bg-[var(--tl-accent)] hover:text-[var(--tl-accent-contrast)] transition-colors cursor-pointer"
            >
              <Compass size={14} aria-hidden="true" />
              <span>{tl.openPortalCta}</span>
            </button>
          )}
        </div>
      </section>

      {/* Quick Ranking / For You Tuning */}
      <section className="tl-right-panel-section">
        <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--tl-text-muted)] pb-2">
          {tl.quickTuning}
        </h3>
        <div className="flex flex-col gap-1.5">
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => onSelectDestination('for_you')}
              aria-pressed={navDestination === 'for_you'}
              className={`h-9 rounded-lg border px-2 text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
                navDestination === 'for_you'
                  ? 'border-[var(--tl-accent-border)] bg-[var(--tl-accent-soft)] text-[var(--tl-accent-text-strong)]'
                  : 'border-transparent bg-[var(--tl-surface-elevated)] text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)]'
              }`}
            >
              <Sparkles size={13} aria-hidden="true" />
              <span className="truncate">{tl.navForYou}</span>
            </button>
            <button
              type="button"
              onClick={() => onSelectDestination('following')}
              aria-pressed={navDestination === 'following'}
              className={`h-9 rounded-lg border px-2 text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
                navDestination === 'following'
                  ? 'border-[var(--tl-accent-border)] bg-[var(--tl-accent-soft)] text-[var(--tl-accent-text-strong)]'
                  : 'border-transparent bg-[var(--tl-surface-elevated)] text-[var(--tl-text-secondary)] hover:text-[var(--tl-text-primary)]'
              }`}
            >
              <Users size={13} aria-hidden="true" />
              <span className="truncate">{tl.navFollowing}</span>
            </button>
          </div>
          {onResetAlgorithm && (
            <button
              type="button"
              onClick={onResetAlgorithm}
              className="tl-tier1 h-9 w-full rounded-lg border border-transparent bg-[var(--tl-surface-elevated)] px-3 text-xs font-medium text-[var(--tl-text-secondary)] hover:border-[var(--tl-border)] hover:text-[var(--tl-text-primary)] inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>{tl.resetAlgorithm}</span>
            </button>
          )}
        </div>
      </section>
    </aside>
  );
};
