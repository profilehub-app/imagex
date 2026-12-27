const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('../frontend-mobile-preview/node_modules/typescript');

function loadPolicyModule() {
  const filePath = path.resolve(
    __dirname,
    '../frontend-mobile-preview/src/services/videosViewOfflinePolicy.ts',
  );
  const source = fs.readFileSync(filePath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      strict: true,
    },
    fileName: filePath,
  }).outputText;
  const mod = { exports: {} };
  const sandbox = { exports: mod.exports, module: mod, require };
  vm.runInNewContext(transpiled, sandbox, { filename: filePath });
  return mod.exports;
}

const policy = loadPolicyModule();

test('Windows/Linux localhost with Wi-Fi OFF keeps local HD library visible while server responds', () => {
  assert.equal(
    policy.shouldShowOfflineVideos({
      videoOriginFilter: 'all',
      isLocalHostClient: true,
      safetyConnection: 'ready',
      isBrowserOnline: false,
      canSyncRemote: true,
      videosLength: 10,
    }),
    false,
  );
  assert.equal(
    policy.shouldShowOfflineVideos({
      videoOriginFilter: 'all',
      isLocalHostClient: true,
      safetyConnection: 'checking',
      isBrowserOnline: false,
      canSyncRemote: true,
      videosLength: 0,
    }),
    false,
  );
  assert.equal(
    policy.shouldShowOfflineVideos({
      videoOriginFilter: 'all',
      isLocalHostClient: true,
      safetyConnection: 'unavailable',
      isBrowserOnline: false,
      canSyncRemote: true,
      videosLength: 10,
    }),
    true,
  );
});

test('Android APK / iOS PWA falls back to offline videos when PC/server is unreachable (Wi-Fi ON or OFF)', () => {
  assert.equal(
    policy.shouldShowOfflineVideos({
      videoOriginFilter: 'all',
      isLocalHostClient: false,
      safetyConnection: 'unavailable',
      isBrowserOnline: true,
      canSyncRemote: true,
      videosLength: 5,
    }),
    true,
  );
  assert.equal(
    policy.shouldShowOfflineVideos({
      videoOriginFilter: 'all',
      isLocalHostClient: false,
      safetyConnection: 'denied',
      isBrowserOnline: true,
      canSyncRemote: true,
      videosLength: 5,
    }),
    true,
  );
  assert.equal(
    policy.shouldShowOfflineVideos({
      videoOriginFilter: 'all',
      isLocalHostClient: false,
      safetyConnection: 'ready',
      isBrowserOnline: false,
      canSyncRemote: true,
      videosLength: 5,
    }),
    true,
  );
  assert.equal(
    policy.shouldShowOfflineVideos({
      videoOriginFilter: 'all',
      isLocalHostClient: false,
      safetyConnection: 'ready',
      isBrowserOnline: true,
      canSyncRemote: true,
      videosLength: 5,
    }),
    false,
  );
  assert.equal(
    policy.shouldShowOfflineVideos({
      videoOriginFilter: 'offline',
      isLocalHostClient: true,
      safetyConnection: 'ready',
      isBrowserOnline: true,
      canSyncRemote: true,
      videosLength: 5,
    }),
    true,
  );
});

test('resolvePlayableVideo switches inline/modal playback to offline blob when server is unreachable or mobile offline', () => {
  const onlineVid = { id: 'v1', streamUrl: '/api/videos/v1/stream' };
  const offlineVid = { id: 'v1', streamUrl: 'blob:local-copy' };
  const map = new Map([['v1', offlineVid]]);

  assert.equal(
    policy.resolvePlayableVideo(onlineVid, {
      isServerUnreachable: true,
      isBrowserOnline: true,
      isLocalHostClient: false,
      offlineVideoById: map,
    }),
    offlineVid,
  );
  assert.equal(
    policy.resolvePlayableVideo(onlineVid, {
      isServerUnreachable: false,
      isBrowserOnline: false,
      isLocalHostClient: false,
      offlineVideoById: map,
    }),
    offlineVid,
  );
  // Desktop localhost with local server responding keeps playing full-res disk stream even when Wi-Fi is OFF
  assert.equal(
    policy.resolvePlayableVideo(onlineVid, {
      isServerUnreachable: false,
      isBrowserOnline: false,
      isLocalHostClient: true,
      offlineVideoById: map,
    }),
    onlineVid,
  );
  assert.equal(
    policy.resolvePlayableVideo(onlineVid, {
      isServerUnreachable: true,
      isBrowserOnline: false,
      isLocalHostClient: true,
      offlineVideoById: map,
    }),
    offlineVid,
  );
  assert.equal(
    policy.resolvePlayableVideo(onlineVid, {
      isServerUnreachable: false,
      isBrowserOnline: true,
      isLocalHostClient: false,
      offlineVideoById: map,
    }),
    onlineVid,
  );
  assert.equal(
    policy.resolvePlayableVideo(offlineVid, {
      isServerUnreachable: true,
      isBrowserOnline: false,
      isLocalHostClient: false,
      offlineVideoById: map,
    }),
    offlineVid,
  );
});

test('hideNsfwOffline, showSafetySelector, and isUnattributedAutoVideo obey Safe Mode rules', () => {
  assert.equal(
    policy.computeHideNsfwOffline({
      safetyConnection: 'ready',
      safeModeEnabled: false,
      offlineSafeModeLocked: false,
    }),
    false,
  );
  assert.equal(
    policy.computeHideNsfwOffline({
      safetyConnection: 'unavailable',
      safeModeEnabled: false,
      offlineSafeModeLocked: true,
    }),
    true,
  );
  assert.equal(
    policy.computeShowSafetySelector({ safeModeEnabled: false, hideNsfwOffline: false }),
    true,
  );
  assert.equal(
    policy.computeShowSafetySelector({ safeModeEnabled: false, hideNsfwOffline: true }),
    false,
  );
  assert.equal(
    policy.computeShowSafetySelector({ safeModeEnabled: true, hideNsfwOffline: false }),
    false,
  );

  assert.equal(policy.isUnattributedAutoVideo({ id: 'a', sourceUrl: undefined, contentSafety: { override: 'auto' } }), true);
  assert.equal(policy.isUnattributedAutoVideo({ id: 'b', sourceUrl: '', contentSafety: undefined }), true);
  assert.equal(policy.isUnattributedAutoVideo({ id: 'c', sourceUrl: '', contentSafety: { override: 'sfw' } }), false);
  assert.equal(policy.isUnattributedAutoVideo({ id: 'd', sourceUrl: '', contentSafety: { override: 'nsfw' } }), false);
  assert.equal(policy.isUnattributedAutoVideo({ id: 'e', sourceUrl: 'https://safe.example/v', contentSafety: { override: 'auto' } }), false);
  assert.equal(
    policy.isUnattributedAutoVideo(
      { id: 'f', sourceUrl: '', contentSafety: { override: 'auto' } },
      { videos: { f: 'nsfw' } },
    ),
    false,
  );
  assert.equal(
    policy.isUnattributedAutoVideo(
      { id: 'g', sourceUrl: '', contentSafety: { override: 'auto' } },
      { videos: { g: 'sfw' } },
    ),
    false,
  );
});
