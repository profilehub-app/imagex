const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');

const front = path.resolve(__dirname, '../frontend-mobile-preview');
const esbuild = require(path.join(front, 'node_modules/esbuild'));

const bundle = esbuild.buildSync({
  stdin: {
    resolveDir: front,
    loader: 'tsx',
    contents: `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { TimelineTopBar } from './src/components/profile-hub/timeline/TimelineTopBar';
      import { TimelineNavigationRail } from './src/components/profile-hub/timeline/TimelineNavigationRail';
      import { TimelineExploreHub } from './src/components/profile-hub/timeline/TimelineExploreHub';
      import { TimelineMobileNav } from './src/components/profile-hub/timeline/TimelineMobileNav';
      import { TimelineRightContextPanel } from './src/components/profile-hub/timeline/TimelineRightContextPanel';
      import { DynamicSourceMonogramIcon } from './src/components/profile-hub/timeline/TimelineBrandIcons';
      import { registerDynamicSources } from './src/components/profile-hub/timeline/timelineSourceCapabilities';
      import { translations } from './src/i18n/translations';

      registerDynamicSources([
        {
          id: 'streamhub',
          displayName: 'StreamHub',
          iconKind: 'video_portal',
          accentColor: '#e11d48',
          origins: ['https://streamhub.example'],
          urlHints: { videoPathRegex: '^/watch/' },
          capabilities: {
            archetype: 'video_portal',
            layoutMode: 'video_wall',
            supportsBrowse: true,
            supportsDirectories: true,
            directoryKinds: ['categories', 'artists', 'channels'],
          },
        },
      ]);

      const noop = () => {};

      export function renderRail(collapsed) {
        return renderToStaticMarkup(
          <TimelineNavigationRail
            isEn={false}
            collapsed={collapsed}
            onToggleCollapsed={noop}
            activeDestination="for_you"
            onSelectDestination={noop}
            activeSource="all"
            sources={[
              { id: 'streamhub', name: 'StreamHub', count: 14, supportsPortal: true },
              { id: 'streamhub_dup', name: 'StreamHub', count: 2, supportsPortal: true },
              { id: 'youtube', name: 'YouTube', count: 6, supportsPortal: false },
            ]}
            onSelectSource={noop}
            onEnterPortalMode={noop}
            onIntegrateUrl={noop}
          />
        );
      }

      export function renderTopBar() {
        return renderToStaticMarkup(
          <TimelineTopBar
            isEn={false}
            canGoBack={true}
            canGoForward={false}
            onGoBack={noop}
            onGoForward={noop}
            onGoHome={noop}
            searchQuery=""
            searchPlaceholder="Buscar..."
            omniSearchLoading={false}
            onSearchQueryChange={noop}
            onSearchClear={noop}
            onSearchSubmit={noop}
            canRefresh={true}
            isRefreshing={false}
            onRefresh={noop}
            onResetAlgorithm={noop}
            onManageSources={noop}
          />
        );
      }

      export function renderExplore(withSources) {
        return renderToStaticMarkup(
          <TimelineExploreHub
            isEn={false}
            sources={withSources ? [{ id: 'streamhub', name: 'StreamHub', itemCount: 14 }] : []}
            onEnterPortalMode={noop}
            onIntegrateUrl={noop}
          />
        );
      }

      export function renderMobileNav() {
        return renderToStaticMarkup(
          <TimelineMobileNav
            isEn={false}
            activeTab="home"
            sourcesCount={3}
            onSelectHome={noop}
            onSelectExplore={noop}
            onSelectSearch={noop}
            onOpenSources={noop}
          />
        );
      }

      export function renderRightPanel() {
        return renderToStaticMarkup(
          <TimelineRightContextPanel
            isEn={false}
            creators={[
              { id: 'c1', name: 'Creator Alpha', handle: '@alpha', avatar: '', site: 'streamhub', profileUrl: 'https://streamhub.example/@alpha' },
            ]}
            posts={[
              {
                id: 'p1',
                creatorId: 'c1',
                creatorName: 'Creator Alpha',
                creatorAvatar: '',
                type: 'video',
                source: 'streamhub',
                title: 'Sample Video',
                comments: [],
                likes: null,
                date: '2026-12-06T18:00:00Z',
              },
            ]}
            activeSource="all"
            navDestination="for_you"
            isVisualBrowseSource={false}
            onSelectCreator={noop}
            onSelectDestination={noop}
            onEnterPortalMode={noop}
            onResetAlgorithm={noop}
          />
        );
      }

      export function renderMonogram() {
        return renderToStaticMarkup(
          <DynamicSourceMonogramIcon sourceId="streamhub" iconKind="video_portal" size={15} />
        );
      }

      export function getDicts() {
        return {
          pt: translations['pt-BR'].profileTimeline,
          en: translations['en-US'].profileTimeline,
        };
      }
    `,
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  loader: { '.css': 'empty' },
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
  logLevel: 'silent',
});

const runner = new Module('phase5-musichub-ui-fixture');
runner._compile(bundle.outputFiles[0].text, path.join(front, 'phase5-musichub-ui-fixture.cjs'));
const { renderRail, renderTopBar, renderExplore, renderMobileNav, renderRightPanel, renderMonogram, getDicts } = runner.exports;

test('TimelineNavigationRail renders 4 destinations, dedupes sources, separates source click from portal entry, and collapses cleanly', () => {
  const expanded = renderRail(false);
  for (const dest of ['for_you', 'following', 'explore', 'library']) {
    assert.ok(expanded.includes(`data-timeline-nav-dest="${dest}"`), `Missing destination ${dest}`);
  }
  assert.ok(expanded.includes('data-timeline-rail-source="all"'), 'Missing All sources row');
  assert.ok(expanded.includes('data-timeline-rail-source="streamhub"'), 'Missing streamhub filter button');
  assert.ok(!expanded.includes('data-timeline-rail-source="streamhub_dup"'), 'Duplicate source label must be deduplicated');
  assert.ok(expanded.includes('data-timeline-rail-portal="streamhub"'), 'Portal entry button should exist for portal-capable source');
  assert.ok(!expanded.includes('data-timeline-rail-portal="youtube"'), 'YouTube feed-only source should not render portal button');

  const collapsed = renderRail(true);
  assert.ok(collapsed.includes('tl-nav-rail--collapsed'), 'Collapsed rail class missing');
  assert.ok(collapsed.includes('data-collapsed="true"'), 'Collapsed attribute missing');
});

test('TimelineTopBar renders history buttons, pill search, notification bell, overflow menu, and h-9 parity', () => {
  const html = renderTopBar();
  assert.ok(html.includes('data-timeline-history-back="true"'), 'History back button missing');
  assert.ok(html.includes('data-timeline-history-forward="true"'), 'History forward button missing');
  assert.ok(html.includes('data-timeline-home-btn="true"'), 'Home button missing');
  assert.ok(html.includes('data-omni-search-input="true"'), 'Search input missing');
  assert.ok(html.includes('data-notification-bell="true"'), 'Notification bell button missing');
  assert.ok(html.includes('data-timeline-topbar-overflow="true"'), 'Overflow menu trigger missing');
  const safeIdx = html.indexOf('data-safe-mode-toggle="true"');
  const bellIdx = html.indexOf('data-notification-bell="true"');
  const overflowIdx = html.indexOf('data-timeline-topbar-overflow="true"');
  assert.ok(safeIdx !== -1 && bellIdx > safeIdx && overflowIdx > bellIdx, 'Right cluster must follow SafeMode -> Bell -> Overflow order');
  const bellTag = html.slice(html.lastIndexOf('<button', bellIdx), html.indexOf('>', bellIdx) + 1);
  assert.ok(bellTag.includes('h-9') && bellTag.includes('w-9'), 'Notification bell must enforce h-9 w-9 parity');
  assert.ok(html.includes('h-9'), 'Action buttons must enforce h-9 parity');
});

test('TimelineExploreHub groups browsable portals with shortcuts and renders empty state when 0 sources exist', () => {
  const populated = renderExplore(true);
  assert.ok(populated.includes('data-timeline-explore-hub="true"'), 'Explore hub root missing');
  assert.ok(populated.includes('data-explore-source-card="streamhub"'), 'StreamHub explore card missing');
  assert.ok(populated.includes('data-explore-enter-portal="streamhub"'), 'Enter portal button missing');
  assert.ok(populated.includes('data-explore-shortcut="streamhub:categories"'), 'Categories shortcut missing');
  assert.ok(populated.includes('data-explore-shortcut="streamhub:artists"'), 'Artists shortcut missing');

  const empty = renderExplore(false);
  assert.ok(empty.includes('data-explore-empty="true"'), 'Empty Explore state missing');
});

test('TimelineMobileNav renders 4 primary buttons with >=44px tap targets', () => {
  const html = renderMobileNav();
  assert.ok(html.includes('data-timeline-mobile-nav="true"'), 'Mobile bottom nav root missing');
  for (const k of ['home', 'explore', 'search', 'sources']) {
    assert.ok(html.includes(`data-mobile-nav="${k}"`), `Missing mobile nav button ${k}`);
  }
  assert.ok(html.includes('min-h-[44px]'), 'Mobile nav targets must be at least 44px tall');
});

test('ProfileTimelineView enforces source filter vs portal separation and 100% bilingual parity', () => {
  const viewSrc = fs.readFileSync(
    path.join(front, 'src/components/profile-hub/timeline/ProfileTimelineView.tsx'),
    'utf8',
  );
  assert.ok(
    viewSrc.includes("useState<'discover' | 'followed'>('followed')"),
    "visualScopeMode must initialize to 'followed' so clicking sources never auto-hijacks into discover portal mode",
  );
  const selectBlock = viewSrc.slice(viewSrc.indexOf('const handleSelectSource'), viewSrc.indexOf('const handleSelectSearchCategory'));
  assert.ok(selectBlock.includes('setPortalModeSource(null)'), 'handleSelectSource must clear portalModeSource');
  assert.ok(selectBlock.includes("setVisualScopeMode('followed')"), "handleSelectSource must keep visualScopeMode in 'followed'");
  assert.ok(viewSrc.includes('data-timeline-context-strip="true"'), 'Sticky context strip missing');
  assert.ok(viewSrc.includes('data-timeline-layout-toggle="true"'), 'Cinema Grid / Stream segmented toggle missing');
  assert.ok(viewSrc.includes('isMobileOnly && !xProfile'), 'Saved Creators mobile strip must not clutter desktop canvas');

  const panelHtml = renderRightPanel();
  assert.ok(panelHtml.includes('data-timeline-right-panel="true"'), 'Right Context Panel missing');
  assert.ok(panelHtml.includes('data-right-panel-creator="c1"'), 'Right Context Panel featured creator missing');

  const monogramHtml = renderMonogram();
  assert.ok(monogramHtml.includes('data-source-monogram="streamhub"'), 'Deterministic source monogram missing');
  assert.ok(monogramHtml.includes('>S<'), 'Source monogram initial missing');

  const { pt, en } = getDicts();
  assert.deepEqual(Object.keys(pt).sort(), Object.keys(en).sort());
  for (const key of [
    'navForYou',
    'navFollowing',
    'navExplore',
    'navLibrary',
    'yourSources',
    'exploreSourceCta',
    'backToFeed',
    'portalModeBadge',
    'mobileNavHome',
    'mobileNavExplore',
    'mobileNavSearch',
    'mobileNavSources',
    'searchPlaceholderAll',
    'mediaAll',
    'mediaVideos',
    'layoutGrid',
    'layoutFeed',
    'featuredCreators',
    'notifications',
    'notificationsUnreadOne',
    'notificationsUnreadMany',
  ]) {
    assert.ok(pt[key] && en[key], `Missing bilingual key profileTimeline.${key}`);
  }
});
