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
      import {
        TIMELINE_CREATOR_COOLDOWN_MS,
        TIMELINE_REFRESH_CONCURRENCY,
        composeFreshFirstFeed,
        computePendingNewPosts,
        runPrioritizedRefreshQueue,
      } from './src/services/timelineLoadingOrchestrator';
      import { TimelineSkeletonGrid } from './src/components/profile-hub/timeline/TimelineSkeletonGrid';
      import { translations } from './src/i18n/translations';

      export {
        TIMELINE_CREATOR_COOLDOWN_MS,
        TIMELINE_REFRESH_CONCURRENCY,
        composeFreshFirstFeed,
        computePendingNewPosts,
        runPrioritizedRefreshQueue,
      };

      export function renderSkeletonGrid(count, disableAnimations) {
        return renderToStaticMarkup(
          <TimelineSkeletonGrid count={count} isEn={false} disableAnimations={disableAnimations} />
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

const runner = new Module('phase6-loading-scroll-fixture');
runner._compile(bundle.outputFiles[0].text, path.join(front, 'phase6-loading-scroll-fixture.cjs'));
const {
  TIMELINE_REFRESH_CONCURRENCY,
  composeFreshFirstFeed,
  computePendingNewPosts,
  runPrioritizedRefreshQueue,
  renderSkeletonGrid,
  getDicts,
} = runner.exports;

function makePost(id, isoDate, url) {
  return {
    id,
    creatorId: 'c1',
    creatorName: 'Clara Motion',
    creatorHandle: '@claramotion',
    creatorAvatar: '',
    type: 'video',
    source: 'streamhub',
    originalUrl: url || `https://streamhub.example/watch/${id}`,
    title: `Video ${id}`,
    comments: [],
    likes: null,
    date: isoDate,
  };
}

test('composeFreshFirstFeed sorts fresh posts newest-first at the top and keeps cached posts strictly below', () => {
  const cached = [
    makePost('old-newest-cached', '2026-06-20T12:00:00Z'),
    makePost('old-oldest-cached', '2026-06-01T12:00:00Z'),
    makePost('dup-fresh', '2026-06-10T12:00:00Z'),
  ];
  const fresh = [
    makePost('fresh-older', '2026-06-09T12:00:00Z'),
    makePost('dup-fresh', '2026-06-15T12:00:00Z'),
    makePost('fresh-newest', '2026-06-25T12:00:00Z'),
  ];

  const merged = composeFreshFirstFeed(fresh, cached);
  // Even though old-newest-cached has a newer date string than fresh-older,
  // cached items MUST remain strictly below the organized Fresh-First batch on open.
  assert.deepEqual(
    merged.map((p) => p.id),
    ['fresh-newest', 'dup-fresh', 'fresh-older', 'old-newest-cached', 'old-oldest-cached'],
  );
});

test('computePendingNewPosts extracts only unseen incoming posts sorted newest-first', () => {
  const visible = [makePost('v1', '2026-06-01T12:00:00Z'), makePost('v2', '2026-06-02T12:00:00Z')];
  const incoming = [
    makePost('v2', '2026-06-02T12:00:00Z'),
    makePost('new-1', '2026-06-03T12:00:00Z'),
    makePost('new-2', '2026-06-05T12:00:00Z'),
  ];

  const pending = computePendingNewPosts(visible, incoming);
  assert.deepEqual(
    pending.map((p) => p.id),
    ['new-2', 'new-1'],
  );
});

test('runPrioritizedRefreshQueue handles 120 creators with bounded concurrency and per-creator cooldown', async () => {
  const now = 1_750_000_000_000;
  const creators = Array.from({ length: 120 }, (_, i) => ({
    id: `creator-${i}`,
    refreshedAt: i < 20 ? now - 60_000 : 0, // 20 inside cooldown
  }));
  const completed = [];
  const res = await runPrioritizedRefreshQueue({
    items: creators,
    concurrency: TIMELINE_REFRESH_CONCURRENCY,
    cooldownMs: 5 * 60_000,
    now,
    getRefreshedAt: (c) => c.refreshedAt,
    worker: async (c) => {
      await new Promise((r) => setTimeout(r, 1));
      completed.push(c.id);
    },
  });

  assert.equal(res.skippedCooldownCount, 20);
  assert.equal(res.completedCount, 100);
  assert.equal(completed.length, 100);
  assert.ok(res.maxObservedConcurrency >= 2 && res.maxObservedConcurrency <= TIMELINE_REFRESH_CONCURRENCY);
});

test('TimelineSkeletonGrid, overflow-anchor CSS, cameraPinNonce scrollTop=0, and i18n contracts hold', () => {
  const animatedHtml = renderSkeletonGrid(6, false);
  assert.ok(animatedHtml.includes('data-timeline-skeleton-grid="true"'), 'Skeleton grid container missing');
  const cardMatches = animatedHtml.match(/data-timeline-skeleton-card="true"/g) || [];
  assert.equal(cardMatches.length, 6, 'Should render 6 skeleton cards');
  assert.ok(animatedHtml.includes('tl-skeleton-shimmer'), 'Animated skeleton should include shimmer class');

  const staticHtml = renderSkeletonGrid(4, true);
  assert.ok(!staticHtml.includes('tl-skeleton-shimmer'), 'disableAnimations must remove shimmer class');

  const css = fs.readFileSync(path.join(front, 'src/components/profile-hub/timeline/timeline-theme.css'), 'utf8');
  assert.ok(/\.tl-feed-list\s*\{[^}]*overflow-anchor:\s*none/.test(css), '.tl-feed-list must set overflow-anchor: none');
  assert.ok(css.includes('.tl-pending-pill'), '.tl-pending-pill CSS class missing');

  const viewSrc = fs.readFileSync(path.join(front, 'src/components/profile-hub/timeline/ProfileTimelineView.tsx'), 'utf8');
  assert.ok(viewSrc.includes('data-pending-new-posts-pill="true"'), 'Pending new posts pill missing from ProfileTimelineView');
  assert.ok(viewSrc.includes('cameraPinNonce'), 'cameraPinNonce layout effect missing');
  assert.ok(viewSrc.includes('flushPendingNewPosts()'), 'flushPendingNewPosts action must wire to pending pill');

  const { pt, en } = getDicts();
  assert.deepEqual(Object.keys(pt).sort(), Object.keys(en).sort());
  for (const k of ['loadingFreshFeed', 'pendingNewPostsSingle', 'pendingNewPostsMany']) {
    assert.ok(pt[k] && en[k], `Missing bilingual key profileTimeline.${k}`);
  }
});
