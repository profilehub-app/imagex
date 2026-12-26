'use strict';

// Force UTC-3 (America/Sao_Paulo) before any Date calls so timezone regressions fail immediately.
process.env.TZ = 'America/Sao_Paulo';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const repoRoot = path.resolve(__dirname, '..');
const localTs = path.join(repoRoot, 'frontend-mobile-preview', 'node_modules', 'typescript');
const ts = fs.existsSync(localTs) ? require(localTs) : require('typescript');

function loadTsModule(relPath, mocks = {}) {
  const absPath = path.join(repoRoot, relPath);
  const source = fs.readFileSync(absPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;
  const mod = { exports: {} };
  const req = (id) => {
    if (Object.prototype.hasOwnProperty.call(mocks, id)) return mocks[id];
    if (id.endsWith('/formatMediaPublishDate') || id === '../utils/formatMediaPublishDate') {
      return loadTsModule('frontend-mobile-preview/src/utils/formatMediaPublishDate.ts');
    }
    throw new Error(`Unexpected require(${id}) in ${relPath}`);
  };
  const fn = vm.runInNewContext(`(function(require, module, exports) { ${transpiled}\n })`, {
    console,
    Date,
    Intl,
    Math,
    Number,
    String,
    Set,
    Map,
    RegExp,
    Array,
    Object,
    Boolean,
    Error,
    TextEncoder,
    Uint8Array,
    Int32Array,
    DataView,
    URL,
    URLSearchParams,
  });
  fn(req, mod, mod.exports);
  return mod.exports;
}

const fmt = loadTsModule('frontend-mobile-preview/src/utils/formatMediaPublishDate.ts');

// 1. Verify TZ=America/Sao_Paulo really is UTC-3 (offset 180 minutes)
const oct14 = fmt.parseSafeCalendarDate('2026-10-14');
assert.ok(oct14 instanceof Date, 'parseSafeCalendarDate must return Date');
assert.equal(oct14.getFullYear(), 2026);
assert.equal(oct14.getMonth(), 9);
assert.equal(oct14.getDate(), 14);
assert.equal(oct14.getHours(), 12, 'Calendar dates must use local noon to avoid UTC-3 / DST shift');

// 2. Branch 1: YYYY-MM-DD in UTC-3 never shifts to day 13
const now = new Date('2026-12-26T12:00:00-03:00');
const dayRes = fmt.formatMediaPublishDate('2026-10-14', 'pt-BR', { now });
assert.ok(dayRes, 'Valid calendar day must format');
assert.equal(dayRes.precision, 'day');
assert.equal(dayRes.isRelative, false);
assert.ok(dayRes.short.includes('14'), `Expected day 14 in short, got "${dayRes.short}"`);
assert.ok(!dayRes.short.includes('13'), `UTC-3 shifted day to 13 in "${dayRes.short}"`);
assert.ok(dayRes.long.includes('14'), `Expected day 14 in long, got "${dayRes.long}"`);

// 3. Branch 2: Full ISO-8601 datetime
const isoRes = fmt.formatMediaPublishDate('2026-10-14T15:30:00Z', 'pt-BR', { now });
assert.ok(isoRes);
assert.equal(isoRes.precision, 'exact');
assert.equal(isoRes.isRelative, false);
assert.ok(isoRes.long.includes('14'));

// 4. Branch 3: Relative text localized without English leak or "Publicado em:"
const relPt = fmt.formatMediaPublishDate('2 months ago', 'pt-BR', { now });
assert.ok(relPt);
assert.equal(relPt.isRelative, true);
assert.equal(relPt.precision, 'approx_relative');
assert.ok(!/months?\s+ago/i.test(relPt.long), `Relative label leaked English: "${relPt.long}"`);
assert.ok(/2\s+meses/i.test(relPt.long), `Expected Portuguese "2 meses", got "${relPt.long}"`);

// 5. Branch 4: Invalid / "0" / "null" -> null (never "Invalid Date")
for (const bad of ['', '   ', '0', 'null', 'undefined', 'Invalid Date', 'NaN', '2026-02-31', 'random garbage']) {
  assert.equal(fmt.formatMediaPublishDate(bad, 'pt-BR', { now }), null, `Expected null for "${bad}"`);
}

// 6. Precision merging in selectPreferredPublishDate
const merged1 = fmt.selectPreferredPublishDate('2 months ago', '2026-10-14', 'pt-BR', { now });
assert.equal(merged1.precision, 'day');
assert.ok(merged1.short.includes('14'));

const merged2 = fmt.selectPreferredPublishDate('2026-10-14', '2026-10-14T15:30:00Z', 'pt-BR', { now });
assert.equal(merged2.precision, 'exact');

// 7. Video posted today in UTC-3 morning must NOT return null or '—'
const morningNow = new Date('2026-12-26T08:00:00-03:00');
const todayFormatted = fmt.formatMediaPublishDate('2026-12-26', 'pt-BR', { now: morningNow });
assert.ok(todayFormatted, 'Video posted today must not become null in UTC-3 morning');
assert.ok(todayFormatted.short.includes('26'));

// 8. profileHubLibraryModel UTC-3 roundtrip safety (prioritize post.date over naive publicationDateRaw)
const libModel = loadTsModule('frontend-mobile-preview/src/services/profileHubLibraryModel.ts');
const normalized = libModel.normalizeTimelinePostToLibraryItem({
  id: 'v1',
  creatorId: 'c1',
  creatorName: 'Creator',
  creatorHandle: '@creator',
  creatorAvatar: '',
  type: 'video',
  title: 'Today Video',
  comments: [],
  likes: null,
  date: '2026-10-14',
  publicationDateRaw: '2026-10-14 00:30:00',
});
assert.ok(normalized);
const roundTripped = libModel.libraryItemToTimelinePost(normalized);
assert.equal(roundTripped.date, '2026-10-14');
assert.equal(roundTripped.publicationDateRaw, '2026-10-14');
assert.equal(roundTripped.publicationDatePrecision, 'day');

// 9. Source contracts: exact precision allowed in timelineModel & timelineCatalogCache, WatchView rules
const timelineModelSrc = fs.readFileSync(
  path.join(repoRoot, 'frontend-mobile-preview/src/components/profile-hub/timeline/timelineModel.ts'),
  'utf8',
);
assert.match(timelineModelSrc, /publicationDatePrecision\?:\s*'day'\s*\|\s*'exact'\s*\|\s*'approx_relative'/);
assert.match(timelineModelSrc, /item\.publicationDatePrecision === 'exact'/);
assert.match(timelineModelSrc, /v\.publishedAt \|\| v\.timeAgo \|\| v\.uploadedAt/);
assert.match(timelineModelSrc, /observed \+ 24 \* 60 \* 60 \* 1000/);

const catalogCacheSrc = fs.readFileSync(
  path.join(repoRoot, 'frontend-mobile-preview/src/services/timelineCatalogCache.ts'),
  'utf8',
);
assert.match(catalogCacheSrc, /post\.publicationDatePrecision === 'exact'/);
assert.match(catalogCacheSrc, /post\.publicationDatePrecision === 'approx_relative'/);

const watchViewSrc = fs.readFileSync(
  path.join(repoRoot, 'frontend-mobile-preview/src/components/profile-hub/timeline/TimelineWatchView.tsx'),
  'utf8',
);
assert.match(watchViewSrc, /WATCH_METADATA_CACHE_MAX\s*=\s*64/);
assert.match(watchViewSrc, /selectPreferredPublishDate/);
assert.match(watchViewSrc, /translations\[watchLocale\]\.timelineBrowse\.uploadDateLabel/);
assert.match(watchViewSrc, /publishDateInfo\.isRelative\s*\?\s*publishDateInfo\.long/);
assert.doesNotMatch(watchViewSrc, /Publicado em:\s*\$\{dateLabel\}/);
assert.match(watchViewSrc, /resolvedUploadDate/);
assert.match(watchViewSrc, /const rawViews = \(video as ProfileHubRelatedVideo & \{ views\?: string \| null \}\)\.views;/);

console.log('PASS: watch_dates_format_v5_unit (TZ=America/Sao_Paulo)');
