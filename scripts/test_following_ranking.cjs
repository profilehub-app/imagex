const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const fs = require('node:fs');

const front = path.resolve(__dirname, '../frontend-mobile-preview');
const esbuildPath = path.join(front, 'node_modules/esbuild');

let mod;
if (fs.existsSync(esbuildPath)) {
  const esbuild = require(esbuildPath);
  const bundle = esbuild.buildSync({
    stdin: {
      resolveDir: front,
      loader: 'ts',
      contents: `
        export {
          rankFollowingPosts,
          evaluateFollowingFairnessMetrics,
        } from './src/services/timelineFollowingRanker';
        export {
          hasKnownExactPublicationDate,
          isTimelineDataPayload,
          mapScanResponseToTimelinePosts,
          mergeRefreshedTimelinePosts,
          timelinePublicationTime,
        } from './src/components/profile-hub/timeline/timelineModel';
        export {
          isTimelineCatalogSnapshot,
          mergeCatalogSnapshots,
        } from './src/services/timelineCatalogCache';
      `,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const m = { exports: {} };
  const fn = new Function('require', 'module', 'exports', bundle.outputFiles[0].text);
  fn(require, m, m.exports);
  mod = m.exports;
} else {
  throw new Error(
    `esbuild not found at ${esbuildPath}. Run npm install inside frontend-mobile-preview first.`,
  );
}

const {
  rankFollowingPosts,
  evaluateFollowingFairnessMetrics,
  hasKnownExactPublicationDate,
  isTimelineDataPayload,
  mapScanResponseToTimelinePosts,
  mergeRefreshedTimelinePosts,
  timelinePublicationTime,
  isTimelineCatalogSnapshot,
  mergeCatalogSnapshots,
} = mod;

const NOW = Date.parse('2026-12-07T18:00:00Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function makePost(overrides = {}) {
  const id = overrides.id || 'p-1';
  const source = overrides.source ?? 'source-alpha';
  return {
    id,
    creatorId: overrides.creatorId || `${source}:creator-1`,
    creatorName: overrides.creatorName || 'Creator One',
    creatorHandle: overrides.creatorHandle || '@creator1',
    creatorAvatar: '',
    type: overrides.type || 'video',
    source,
    originalUrl: overrides.originalUrl || `https://${source}.example/watch/${id}`,
    title: overrides.title || `Video ${id}`,
    comments: [],
    likes: null,
    date: overrides.date ?? '',
    dateObservedAt: overrides.dateObservedAt,
    publicationDateRaw: overrides.publicationDateRaw,
    publicationDatePrecision: overrides.publicationDatePrecision,
    firstSeenAt: overrides.firstSeenAt,
    isIncrementalDiscovery: overrides.isIncrementalDiscovery,
    sourceOrdinal: overrides.sourceOrdinal,
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('T1: Reproduces reported multi-source starvation and eliminates it (325 dated + 3,120 undated)', () => {
  const posts = [];
  for (let i = 0; i < 325; i++) {
    const ts = new Date(NOW - (i === 0 ? HOUR : i * DAY)).toISOString();
    posts.push(
      makePost({
        id: `alpha-${i}`,
        source: 'source-alpha',
        creatorId: `source-alpha:c${i % 8}`,
        date: ts,
        dateObservedAt: new Date(NOW).toISOString(),
        sourceOrdinal: i,
      }),
    );
  }
  const undatedSpec = [
    ['source-beta', 1600],
    ['source-gamma', 800],
    ['source-delta', 600],
    ['source-epsilon', 120],
  ];
  for (const [src, count] of undatedSpec) {
    for (let i = 0; i < count; i++) {
      posts.push(
        makePost({
          id: `${src}-${i}`,
          source: src,
          creatorId: `${src}:c${i % 6}`,
          date: '',
          sourceOrdinal: i,
        }),
      );
    }
  }

  const t0 = performance.now();
  const ranked = rankFollowingPosts(posts, { activeSource: 'all', now: NOW });
  const elapsedMs = performance.now() - t0;

  assert.equal(ranked.length, posts.length, 'must preserve all posts without loss or duplication');
  const metrics = evaluateFollowingFairnessMetrics(ranked);
  const top100Metrics = evaluateFollowingFairnessMetrics(ranked.slice(0, 100));

  assert.ok(metrics.sourceCoverageAt10 >= 3, `Expected >=3 sources in Top 10, got ${metrics.sourceCoverageAt10}`);
  assert.equal(metrics.sourceCoverageAt20, 5, `Expected all 5 sources in Top 20, got ${metrics.sourceCoverageAt20}`);
  assert.ok(top100Metrics.maxConsecutiveSameSource <= 2, `Expected max consecutive <= 2 in Top 100, got ${top100Metrics.maxConsecutiveSameSource}`);
  assert.equal(metrics.intraSourceInversions, 0, 'must have 0 intra-source inversions (Kendall Tau = 1.0)');
  assert.ok(elapsedMs < 30, `Expected fast zero-alloc ranking on 3,445 posts (<30ms), took ${elapsedMs.toFixed(1)}ms`);
});

test('T2: Strict intra-source chronological fidelity (Kendall Tau = 1.0)', () => {
  const posts = [];
  for (const src of ['s1', 's2', 's3', 's4']) {
    for (let i = 0; i < 20; i++) {
      const hasDate = src === 's1' || src === 's2';
      posts.push(
        makePost({
          id: `${src}-${i}`,
          source: src,
          creatorId: `${src}:c${i % 3}`,
          date: hasDate ? new Date(NOW - (i + 1) * 3 * HOUR).toISOString() : '',
          dateObservedAt: hasDate ? new Date(NOW).toISOString() : undefined,
          sourceOrdinal: i,
        }),
      );
    }
  }
  const ranked = rankFollowingPosts(posts, { activeSource: 'all', now: NOW });
  const metrics = evaluateFollowingFairnessMetrics(ranked);
  assert.equal(metrics.intraSourceInversions, 0);
});

test('T3: Fresh verified post beats backfill, but 1-year-old dated posts do not bury undated sources', () => {
  const posts = [
    makePost({
      id: 'alpha-fresh',
      source: 'source-alpha',
      date: new Date(NOW - 30 * 60 * 1000).toISOString(),
      dateObservedAt: new Date(NOW).toISOString(),
      sourceOrdinal: 0,
    }),
    ...Array.from({ length: 15 }, (_, i) =>
      makePost({
        id: `alpha-old-${i}`,
        source: 'source-alpha',
        date: new Date(NOW - (365 + i) * DAY).toISOString(),
        dateObservedAt: new Date(NOW).toISOString(),
        sourceOrdinal: i + 1,
      }),
    ),
    ...Array.from({ length: 10 }, (_, i) =>
      makePost({
        id: `beta-${i}`,
        source: 'source-beta',
        date: '',
        sourceOrdinal: i,
      }),
    ),
  ];

  const ranked = rankFollowingPosts(posts, { activeSource: 'all', now: NOW });
  assert.equal(ranked[0].id, 'alpha-fresh', 'fresh 30-min post should be #1');
  const top5Sources = new Set(ranked.slice(0, 5).map((p) => p.source));
  assert.ok(top5Sources.has('source-beta'), 'undated source top items must appear in Top 5 ahead of 1-year-old dated posts');
});

test('T4: Incremental discovery surfaces at top, while initial backfill does not hijack feed', () => {
  const posts = [
    makePost({
      id: 'alpha-1h',
      source: 'source-alpha',
      date: new Date(NOW - HOUR).toISOString(),
      dateObservedAt: new Date(NOW).toISOString(),
      sourceOrdinal: 0,
    }),
    makePost({
      id: 'beta-inc-new',
      source: 'source-beta',
      date: '',
      firstSeenAt: NOW - 5 * 60 * 1000,
      isIncrementalDiscovery: true,
      sourceOrdinal: 0,
    }),
    makePost({
      id: 'gamma-backfill',
      source: 'source-gamma',
      date: '',
      firstSeenAt: NOW,
      isIncrementalDiscovery: false,
      sourceOrdinal: 0,
    }),
  ];

  const ranked = rankFollowingPosts(posts, { activeSource: 'all', now: NOW });
  const betaPos = ranked.findIndex((p) => p.id === 'beta-inc-new');
  const gammaPos = ranked.findIndex((p) => p.id === 'gamma-backfill');
  assert.ok(betaPos < gammaPos, 'incremental discovery must outrank initial backfill');
  assert.ok(betaPos <= 1, 'incremental discovery from 5 min ago should be in Top 2');
});

test('T5: Upload burst protection caps consecutive same-source runs to <= 2', () => {
  const posts = [];
  for (let i = 0; i < 30; i++) {
    posts.push(
      makePost({
        id: `burst-${i}`,
        source: 'source-alpha',
        creatorId: `source-alpha:c${i % 4}`,
        date: new Date(NOW - i * 60 * 1000).toISOString(),
        dateObservedAt: new Date(NOW).toISOString(),
        sourceOrdinal: i,
      }),
    );
  }
  for (let i = 0; i < 15; i++) {
    posts.push(makePost({ id: `beta-${i}`, source: 'source-beta', sourceOrdinal: i }));
    posts.push(makePost({ id: `gamma-${i}`, source: 'source-gamma', sourceOrdinal: i }));
  }

  const ranked = rankFollowingPosts(posts, { activeSource: 'all', now: NOW });
  let maxRun = 0;
  let run = 0;
  let prev = '';
  for (const p of ranked.slice(0, 30)) {
    if (p.source === prev) run++;
    else {
      prev = p.source;
      run = 1;
    }
    if (run > maxRun) maxRun = run;
  }
  assert.ok(maxRun <= 2, `Expected max consecutive run <= 2 during burst, got ${maxRun}`);
});

test('T6: Zero hardcode — synthetic random source names behave identically', () => {
  const mk = (names) =>
    names.flatMap((src) =>
      Array.from({ length: 10 }, (_, i) =>
        makePost({ id: `${src}-${i}`, source: src, sourceOrdinal: i }),
      ),
    );
  const r1 = rankFollowingPosts(mk(['site-x91', 'portal-k42', 'feed-m07']), {
    activeSource: 'all',
    now: NOW,
  });
  const m1 = evaluateFollowingFairnessMetrics(r1);
  assert.equal(m1.sourceCoverageAt10, 3);
  assert.equal(m1.intraSourceInversions, 0);
});

test('T7: Single-source mode preserves pure chronological ordering without blending', () => {
  const posts = Array.from({ length: 10 }, (_, i) =>
    makePost({
      id: `solo-${i}`,
      source: 'source-alpha',
      date: new Date(NOW - (10 - i) * HOUR).toISOString(),
      dateObservedAt: new Date(NOW).toISOString(),
      sourceOrdinal: i,
    }),
  );
  const ranked = rankFollowingPosts(posts, { activeSource: 'source-alpha', now: NOW });
  assert.equal(ranked[0].id, 'solo-9');
  assert.equal(ranked[9].id, 'solo-0');
});

test('T8: Edge cases (empty, single, future/invalid dates, missing dateObservedAt, all-undated, identical dates)', () => {
  assert.deepEqual(rankFollowingPosts([], { now: NOW }), []);
  assert.equal(rankFollowingPosts([makePost({ id: 'only-1' })], { now: NOW }).length, 1);

  // Relative PT/EN labels WITH dateObservedAt
  assert.equal(
    timelinePublicationTime(makePost({ id: 'pt-1', date: 'há 2 dias', dateObservedAt: new Date(NOW).toISOString() })),
    NOW - 2 * DAY,
  );
  assert.equal(
    timelinePublicationTime(makePost({ id: 'en-1', date: '3h ago', dateObservedAt: new Date(NOW).toISOString() })),
    NOW - 3 * HOUR,
  );
  assert.equal(
    timelinePublicationTime(makePost({ id: 'pt-yest', date: 'ontem', dateObservedAt: new Date(NOW).toISOString() })),
    NOW - DAY,
  );

  // Relative label WITHOUT dateObservedAt must return null
  assert.equal(timelinePublicationTime(makePost({ id: 'no-obs', date: '2 days ago' })), null);

  // Future date beyond dateObservedAt must return null (no future hijacking)
  assert.equal(
    timelinePublicationTime(makePost({ id: 'future', date: '2099-01-01', dateObservedAt: new Date(NOW).toISOString() })),
    null,
  );

  // Invalid / garbage date string returns null
  assert.equal(
    timelinePublicationTime(makePost({ id: 'bad', date: 'not-a-date', dateObservedAt: new Date(NOW).toISOString() })),
    null,
  );

  // Identical dates across multiple sources & all-undated pool never throw or drop items
  const sameTs = new Date(NOW - HOUR).toISOString();
  const tied = ['s1', 's2', 's3'].flatMap((src) =>
    Array.from({ length: 4 }, (_, i) =>
      makePost({ id: `${src}-${i}`, source: src, date: sameTs, dateObservedAt: new Date(NOW).toISOString(), sourceOrdinal: i }),
    ),
  );
  const rankedTied = rankFollowingPosts(tied, { activeSource: 'all', now: NOW });
  assert.equal(rankedTied.length, tied.length);
  assert.equal(evaluateFollowingFairnessMetrics(rankedTied).sourceCoverageAt10, 3);
});

test('T9: Determinism & permutation invariance across 20 shuffled inputs', () => {
  const base = [];
  for (const src of ['s-a', 's-b', 's-c', 's-d']) {
    for (let i = 0; i < 8; i++) {
      base.push(makePost({ id: `${src}-${i}`, source: src, sourceOrdinal: i }));
    }
  }
  const refIds = rankFollowingPosts(base, { activeSource: 'all', now: NOW }).map((p) => p.id);

  for (let seed = 1; seed <= 20; seed++) {
    const rng = mulberry32(seed * 7919);
    const shuffled = [...base];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    const ids = rankFollowingPosts(shuffled, { activeSource: 'all', now: NOW }).map((p) => p.id);
    assert.deepEqual(ids, refIds, `Permutation seed=${seed} diverged from canonical order`);
  }
});

test('T10: Zero fabricated dates, immutable firstSeenAt, symmetric false preservation & snapshot validation', () => {
  const t1 = NOW - 5 * DAY;
  const t2 = NOW;
  const initial = [
    makePost({ id: 'u1', source: 'source-beta', date: '', firstSeenAt: t1, isIncrementalDiscovery: false }),
  ];
  const refreshed = [
    makePost({ id: 'u2', source: 'source-beta', date: '' }),
    makePost({ id: 'u1', source: 'source-beta', date: '' }),
  ];

  const merged = mergeRefreshedTimelinePosts(initial, refreshed, {
    markIncremental: true,
    observedAt: t2,
  });
  const u1 = merged.find((p) => p.id === 'u1');
  const u2 = merged.find((p) => p.id === 'u2');
  assert.equal(u1.firstSeenAt, t1, 'existing firstSeenAt must remain immutable');
  assert.equal(u1.isIncrementalDiscovery, false, 'existing backfill item must not become incremental');
  assert.equal(u2.firstSeenAt, t2);
  assert.equal(u2.isIncrementalDiscovery, true);
  assert.equal(hasKnownExactPublicationDate(u2), false, 'must never fabricate exact publication date');
  assert.equal(u2.date, '', 'post.date must stay empty');

  assert.equal(isTimelineDataPayload({ creators: [], posts: merged }), true);

  // Symmetric false preservation in mergeCatalogSnapshots (even when older has true & newer has false)
  const snapOld = {
    version: 1,
    savedAt: new Date(t1).toISOString(),
    creators: [],
    posts: [{ ...u1, dateObservedAt: new Date(t2).toISOString(), firstSeenAt: t2, isIncrementalDiscovery: true }],
    identityHints: [],
    creatorRefreshedAt: { 'source-beta:creator-1': t1 },
  };
  const snapNew = {
    version: 1,
    savedAt: new Date(t2).toISOString(),
    creators: [],
    posts: [{ ...u1, dateObservedAt: new Date(t1).toISOString(), firstSeenAt: t1, isIncrementalDiscovery: false }],
    identityHints: [],
    creatorRefreshedAt: { 'source-beta:creator-1': t2 },
  };
  assert.equal(isTimelineCatalogSnapshot(snapNew), true);
  const mergedSnap = mergeCatalogSnapshots(snapOld, snapNew);
  const mergedU1 = mergedSnap.posts.find((p) => p.id === 'u1');
  assert.equal(mergedU1.firstSeenAt, t1, 'catalog snapshot merge must keep earliest firstSeenAt');
  assert.equal(mergedU1.isIncrementalDiscovery, false, 'symmetric false protection must prevent flip to true');

  // Negative schema validation tests for isTimelineCatalogSnapshot
  assert.equal(
    isTimelineCatalogSnapshot({ ...snapNew, posts: [{ ...u1, firstSeenAt: Number.NaN }] }),
    false,
    'NaN firstSeenAt must be rejected',
  );
  assert.equal(
    isTimelineCatalogSnapshot({ ...snapNew, posts: [{ ...u1, sourceOrdinal: -1 }] }),
    false,
    'negative sourceOrdinal must be rejected',
  );
  assert.equal(
    isTimelineCatalogSnapshot({ ...snapNew, posts: [{ ...u1, isIncrementalDiscovery: 'yes' }] }),
    false,
    'non-boolean isIncrementalDiscovery must be rejected',
  );
});

test('T11: mapScanResponseToTimelinePosts assigns per-section sourceOrdinal (videos, albums, gifs) & offsets off-page existing items', () => {
  const creator = {
    id: 'portal:c1',
    name: 'Creator Multi',
    handle: '@creatormulti',
    avatar: '',
    profileUrl: 'https://portal.example/u/creatormulti',
    site: 'portal',
    verified: false,
    stats: {},
  };
  const existingOffPage = makePost({
    id: 'old-offpage',
    creatorId: creator.id,
    source: 'portal',
    originalUrl: 'https://portal.example/watch/old-offpage',
    sourceOrdinal: 0,
  });
  const existingOnPage = makePost({
    id: 'vid-existing',
    creatorId: creator.id,
    source: 'portal',
    originalUrl: 'https://portal.example/watch/v2',
    sourceOrdinal: undefined,
  });
  const scan = {
    source_checked_at: new Date(NOW).toISOString(),
    canonical_videos: [
      { id: 'v1', originalUrl: 'https://portal.example/watch/v1', title: 'New Video 1' },
      { id: 'v2', originalUrl: 'https://portal.example/watch/v2', title: 'Existing Video 2' },
    ],
    canonical_albums: [
      { id: 'a1', url: 'https://portal.example/album/a1', title: 'Album 1', photoCount: 12 },
    ],
    canonical_gifs: [
      { id: 'g1', url: 'https://portal.example/gif/g1', title: 'Gif 1' },
    ],
  };

  const mapped = mapScanResponseToTimelinePosts(creator, scan, [existingOffPage, existingOnPage]);
  const v1 = mapped.find((p) => p.originalUrl === 'https://portal.example/watch/v1');
  const v2 = mapped.find((p) => p.originalUrl === 'https://portal.example/watch/v2');
  const a1 = mapped.find((p) => p.albumUrl === 'https://portal.example/album/a1');
  const g1 = mapped.find((p) => p.originalUrl === 'https://portal.example/gif/g1');
  const off = mapped.find((p) => p.id === 'old-offpage');

  assert.equal(v1.sourceOrdinal, 0, 'first video has ordinal 0');
  assert.equal(v2.sourceOrdinal, 1, 'existing video refreshed via claimSource gets updated ordinal 1');
  assert.equal(a1.sourceOrdinal, 0, 'first album starts at ordinal 0 in its own section');
  assert.equal(g1.sourceOrdinal, 0, 'first gif starts at ordinal 0 in its own section');
  assert.ok(off.sourceOrdinal >= 2, `off-page existing item must be offset after active page (got ${off.sourceOrdinal})`);
});
