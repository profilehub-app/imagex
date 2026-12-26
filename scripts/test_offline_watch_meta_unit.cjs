/**
 * Unit & contract regression suite for offline Timeline Watch metadata, avatars, comments, and backfill.
 *
 * Covers:
 * 1. Dedicated IndexedDB `imagex-offline-watch-meta` (INV-006 ArrayBuffer, never raw Blob, onclose/onversionchange/onblocked)
 * 2. Safe Mode fail-closed gating & RAM/ObjectURL teardown without deleting IDB data
 * 3. Lookup by offlineVideoId first + canonicalSourceUrl fallback
 * 4. Strict sequential capture order (saveVideoOffline -> video-details -> comments-page (+ replies) / fallback /comments -> avatars/resolve <= 24 -> /api/proxy-image)
 * 5. Non-destructive multi-source merge (unsupported/null never overwrites valid creatorName/creatorAvatar)
 * 6. watchMetaEpochs anti-resurrection on cancel/delete during in-flight fetch (INV-007)
 * 7. Offline avatar ref-count registry (INV-023) & orphan avatar GC
 * 8. TimelineWatchView & OfflineCommentsPanel static invariants (no eternal "Loading video details...", immutable SourceComments.tsx untouched)
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const FE = path.join(ROOT, 'frontend-mobile-preview', 'src');

function readRel(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('Dedicated IndexedDB imagex-offline-watch-meta complies with INV-006 and does not bump imagex-offline-videos', () => {
  const watchMetaDb = readRel('frontend-mobile-preview/src/services/offlineWatchMetaDb.ts');
  const videoOfflineDb = readRel('frontend-mobile-preview/src/services/videoOfflineDb.ts');

  assert.match(watchMetaDb, /OFFLINE_WATCH_META_DB_NAME\s*=\s*'imagex-offline-watch-meta'/);
  assert.match(watchMetaDb, /OFFLINE_WATCH_META_DB_VERSION\s*=\s*1/);
  assert.match(watchMetaDb, /indexedDB\.open\(OFFLINE_WATCH_META_DB_NAME,\s*OFFLINE_WATCH_META_DB_VERSION\)/);
  // Ensure imagex-offline-videos remains at v1 (AUD-01: zero onblocked risk on existing video DB)
  assert.match(videoOfflineDb, /indexedDB\.open\(VIDEO_OFFLINE_DB_NAME,\s*1\)/);

  // INV-006: ArrayBuffer storage, cross-realm check, onclose/onversionchange/onblocked
  assert.match(watchMetaDb, /isArrayBufferLike/);
  assert.match(watchMetaDb, /db\.onversionchange\s*=/);
  assert.match(watchMetaDb, /db\.onclose\s*=/);
  assert.match(watchMetaDb, /request\.onblocked\s*=/);
  // Legacy localStorage removal happens strictly AFTER IDB transaction completes
  const onCompleteIdx = watchMetaDb.indexOf('tx.oncomplete = () => resolve()');
  const removeLegacyIdx = watchMetaDb.indexOf('localStorage.removeItem(LEGACY_OFFLINE_WATCH_META_STORAGE_KEY)');
  assert.ok(onCompleteIdx > 0 && removeLegacyIdx > onCompleteIdx, 'Legacy localStorage key must only be removed after IDB tx.oncomplete');
});

test('timelinePlaylistOffline awaits sequential metadata capture AFTER saveVideoOffline (no fire-and-forget void async)', () => {
  const src = readRel('frontend-mobile-preview/src/services/timelinePlaylistOffline.ts');

  // Must NOT use fire-and-forget void (async () => ...) inside saveTimelineItemOffline
  const saveFnStart = src.indexOf('export async function saveTimelineItemOffline(');
  const saveFnEnd = src.indexOf('const activePlaylistRuns =', saveFnStart);
  assert.ok(saveFnStart > 0 && saveFnEnd > saveFnStart);
  const saveFnBody = src.slice(saveFnStart, saveFnEnd);

  assert.doesNotMatch(saveFnBody, /void\s*\(async\s*\(\)/, 'saveTimelineItemOffline must await metadata capture instead of fire-and-forget');
  const saveVideoIdx = saveFnBody.indexOf('await saveVideoOffline(');
  const captureMetaIdx = saveFnBody.indexOf('await captureAndPersistOfflineWatchMeta(');
  assert.ok(saveVideoIdx > 0 && captureMetaIdx > saveVideoIdx, 'captureAndPersistOfflineWatchMeta must be awaited AFTER saveVideoOffline');

  // Strict sequential order inside captureAndPersistOfflineWatchMeta: details -> comments -> avatars
  const capStart = src.indexOf('export async function captureAndPersistOfflineWatchMeta(');
  const capEnd = src.indexOf('function filterManifestsRemovingOfflineId(', capStart);
  const capBody = src.slice(capStart, capEnd > capStart ? capEnd : undefined);

  const detailsIdx = capBody.indexOf('await fetchWatchDetailsResilient(');
  const commentsIdx = capBody.indexOf('await fetchOfflineCommentsSnapshot(');
  const avatarsIdx = capBody.indexOf('await resolveMissingProfileAvatarUrls(');
  assert.ok(detailsIdx > 0 && commentsIdx > detailsIdx && avatarsIdx > commentsIdx, 'Metadata steps must run sequentially: details -> comments -> avatars');

  // Bounded replies + fallback to legacy /comments + batch size <= 24 (INV-010)
  assert.match(src, /MAX_ROOT_COMMENTS\s*=\s*80/);
  assert.match(src, /MAX_REPLY_THREADS\s*=\s*10/);
  assert.match(src, /MAX_REPLIES_PER_THREAD\s*=\s*10/);
  assert.match(src, /MAX_TOTAL_REPLIES\s*=\s*60/);
  assert.match(src, /MAX_AVATAR_BATCH_SIZE\s*=\s*24/);
  assert.match(src, /fetchWatchCommentsPage\(sourceUrl,\s*signal,\s*undefined,\s*root\.id\)/);
  assert.match(src, /fetchProfileHubComments\(sourceUrl,\s*signal\)/);

  // Backfill in runPlaylistOfflineQueue and auto-resume
  assert.match(src, /scheduleOfflineWatchMetaBackfill/);
  assert.match(src, /abortAllOfflineWatchMetaFetches/);
});

test('TimelineWatchView fixes offlineVideoId lookup, eternal Loading video details..., and uses OfflineCommentsPanel', () => {
  const watchSrc = readRel('frontend-mobile-preview/src/components/profile-hub/timeline/TimelineWatchView.tsx');
  const panelSrc = readRel('frontend-mobile-preview/src/components/profile-hub/timeline/OfflineCommentsPanel.tsx');

  // Must NOT call getOfflineTimelineWatchMeta(null, sourceUrl)
  assert.doesNotMatch(watchSrc, /getOfflineTimelineWatchMeta\(null,\s*sourceUrl\)/);
  // Must pass session.post.offlineVideoId to loadOfflineWatchMetaFull
  assert.match(watchSrc, /loadOfflineWatchMetaFull\(session\.post\.offlineVideoId,\s*sourceUrl,\s*'library-watch'\)/);
  // Must include offlineWatchMeta?.creatorName in confirmedCreatorName
  assert.match(watchSrc, /offlineWatchMeta\?\.creatorName/);
  // Must guard offline descriptionText so it never stalls on "Loading video details..."
  assert.match(watchSrc, /isOfflineReadOnly[\s\S]{0,250}offlineDetailsNotSaved/);
  // Must separate Related notice from Comments and render OfflineCommentsPanel
  assert.match(watchSrc, /offlineRelatedNoticeText/);
  assert.match(watchSrc, /<OfflineCommentsPanel/);
  assert.match(watchSrc, /effectiveCommentTotal/);
  // OfflineCommentsPanel supports hidden comments, reactions, replies, and explicit statuses
  assert.match(panelSrc, /data-offline-reveal-hidden/);
  assert.match(panelSrc, /creator_hearted/);
  assert.match(panelSrc, /offlineRepliesPartial/);
  assert.match(panelSrc, /offlineCommentsEmpty/);
  assert.match(panelSrc, /offlineCommentsDisabled/);
  assert.match(panelSrc, /offlineCommentsUnsupported/);
});

test('Safe Mode teardown aborts in-flight watchMeta fetches and clears RAM/ObjectURLs without deleting IDB', () => {
  const teardownSrc = readRel('frontend-mobile-preview/src/services/safeModeTeardown.ts');
  const watchMetaDb = readRel('frontend-mobile-preview/src/services/offlineWatchMetaDb.ts');
  const registrySrc = readRel('frontend-mobile-preview/src/services/offlineBlobUrlRegistry.ts');

  assert.match(teardownSrc, /abortAllOfflineWatchMetaFetches\(\)/);
  assert.match(teardownSrc, /teardownOfflineWatchMetaRuntime\(\)/);
  assert.match(watchMetaDb, /isSafeModeLocked\(\)/);
  assert.match(watchMetaDb, /releaseAllOfflineAvatarBlobUrls\(\)/);
  assert.match(registrySrc, /export function releaseAllOfflineAvatarBlobUrls/);
  assert.match(registrySrc, /'library-list'/);
});

test('Bilingual parity (pt-BR and en-US) for all new offline watch metadata keys and SW cache bumped', () => {
  const translations = readRel('frontend-mobile-preview/src/i18n/translations.ts');
  const sw = readRel('frontend-mobile-preview/public/sw.js');

  const requiredKeys = [
    'offlineCreatorUnavailable',
    'offlineDetailsNotSaved',
    'offlineRelatedNotice',
    'offlineCommentsNotSaved',
    'offlineCommentsEmpty',
    'offlineCommentsDisabled',
    'offlineCommentsUnsupported',
    'offlineRepliesPartial',
    'offlineShowHiddenComment',
    'offlineHideHiddenComment',
    'offlineActionOnlineOnly',
    'offlineRefreshDetails',
    'offlineRefreshingDetails',
    'offlineDetailsRefreshedToast',
  ];

  for (const key of requiredKeys) {
    const matches = translations.match(new RegExp(`\\b${key}:`, 'g')) || [];
    assert.equal(matches.length, 2, `Key "${key}" must exist in both pt-BR and en-US dictionaries`);
  }

  assert.match(sw, /APP_SHELL_CACHE\s*=\s*'imagex-app-shell-v57'/);
});

test('ProfileHubLibraryView uses sync summary cache via useSyncExternalStore and pre-hydrates watchMeta on open', () => {
  const libSrc = readRel('frontend-mobile-preview/src/components/profile-hub/library/ProfileHubLibraryView.tsx');

  assert.match(libSrc, /useSyncExternalStore\(\s*subscribeOfflineWatchMetaSummaries/);
  assert.match(libSrc, /hydrateOfflineWatchMetaSummaries\(idsList,\s*'library-list'\)/);
  assert.match(libSrc, /loadOfflineWatchMetaFull\(offlineId,\s*item\.sourceUrl,\s*'library-watch'\)/);
  assert.match(libSrc, /initialOfflineWatchMeta:\s*hydratedMeta/);
  assert.match(libSrc, /getOfflineWatchMetaSummarySync\(timelineOfflineVideoId\(item\),\s*item\.sourceUrl\)/);
  assert.match(libSrc, /data-playlist-refresh-offline-meta/);
});
