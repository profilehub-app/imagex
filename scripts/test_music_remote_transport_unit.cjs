/**
 * Etapa 0 + Frente A Unit Tests:
 * - Remote transport routing (zero local store mutations when `remote_controlling`)
 * - Keyboard shortcuts routing through `musicTransport`
 * - Local mode delegation
 * - `resolveRemoteProgressSec` interpolation & clamping
 * - `playEntries()` resets `connectMode` to `'local'`
 * - Component contracts in MusicPlayerBar, MusicAudioEngine, MusicHubShell, App, MusicConnectHost
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
function readRepo(relPath) {
  return fs.readFileSync(path.resolve(__dirname, '..', relPath), 'utf8');
}

function transpileTs(relPath) {
  const fullPath = path.resolve(__dirname, '..', relPath);
  const src = fs.readFileSync(fullPath, 'utf8');
  try {
    const ts = require(path.resolve(__dirname, '../frontend-mobile-preview/node_modules/typescript'));
    return ts.transpileModule(src, {
      fileName: fullPath,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
      },
    }).outputText;
  } catch {
    const babel = require('/usr/share/nodejs/@babel/core');
    return babel.transformSync(src, {
      filename: fullPath,
      presets: [['/usr/share/nodejs/@babel/preset-typescript', { isTSX: relPath.endsWith('.tsx'), allExtensions: true }]],
      plugins: ['/usr/share/nodejs/@babel/plugin-transform-modules-commonjs'],
    }).code;
  }
}

function loadTs(relPath, mocks = {}) {
  const code = transpileTs(relPath);
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', code);
  fn(
    mod.exports,
    (id) => {
      for (const [key, val] of Object.entries(mocks)) {
        if (id.endsWith(key)) return val;
      }
      return {};
    },
    mod,
  );
  return mod.exports;
}

const transportMod = loadTs('frontend-mobile-preview/src/services/musicTransportController.ts', {
  useMusicPlayerStore: { useMusicPlayerStore: { getState: () => ({}) } },
  musicDeviceHandoff: { musicConnectClient: { getState: () => ({ devices: [] }), sendRemoteCommand: async () => true } },
  MusicAudioEngine: { getPlaybackTimeSec: () => 0 },
});

// 1. Remote controlling mode: all commands route to sendRemoteCommand with ZERO local mutations
let localMutations = 0;
const sentCommands = [];
let fakeNow = 10_000;

const remotePlayerState = {
  connectMode: 'remote_controlling',
  remoteDeviceId: 'dev_iphone_99',
  remoteDeviceName: 'iPhone',
  status: 'paused', // local is paused, while remote device is playing!
  currentEntry: { entry_id: 'old_pc_track', title: 'Old PC Track' },
  durationSec: 180,
  volume: 0.4,
  muted: false,
  shuffle: false,
  repeat: 'off',
  setPlaying: () => { localMutations += 1; },
  nextTrack: () => { localMutations += 1; return null; },
  previousTrack: () => { localMutations += 1; return { restarted: false, entry: null }; },
  requestSeek: () => { localMutations += 1; },
  setVolume: () => { localMutations += 1; },
  toggleMute: () => { localMutations += 1; },
  toggleShuffle: () => { localMutations += 1; },
  cycleRepeat: () => { localMutations += 1; },
};

const remoteConnectState = {
  connected: true,
  selfDeviceId: 'dev_pc_01',
  awaitingGesture: false,
  pendingHandoffTarget: null,
  lastError: null,
  devices: [
    {
      device_id: 'dev_iphone_99',
      label: 'iPhone',
      kind: 'mobile',
      is_playing: true,
      current_title: 'Remote Song',
      current_artist: 'Remote Artist',
      position_sec: 40,
      duration_sec: 200,
      volume: 0.6,
      muted: false,
      shuffle: false,
      repeat: 'off',
      active_jam_id: null,
      lease_remaining_sec: 40,
      received_at_ms: 8_000,
    },
  ],
};

const remoteCtrl = transportMod.createMusicTransportController({
  getPlayerState: () => remotePlayerState,
  getConnectState: () => remoteConnectState,
  sendRemoteCommand: async (targetId, command, value) => {
    sentCommands.push({ targetId, command, value });
    return true;
  },
  getLocalPlaybackTimeSec: () => 12,
  now: () => fakeNow,
  throttleMs: 150,
});

// togglePlay MUST inspect remote device is_playing (true -> 'pause'), NOT local status ('paused')
remoteCtrl.togglePlay();
remoteCtrl.next();
remoteCtrl.previous(12);
remoteCtrl.seek(75);
remoteCtrl.setVolume(0.85);
remoteCtrl.toggleMute();
remoteCtrl.toggleShuffle();
remoteCtrl.cycleRepeat();

// Simulate keyboard shortcuts invoking controller
const shortcutsMod = loadTs('frontend-mobile-preview/src/services/musicKeyboardShortcuts.ts');
const keyAction = shortcutsMod.resolveMusicShortcutAction({
  key: ' ',
  code: 'Space',
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
});
assert.strictEqual(keyAction, 'toggle_play');
if (keyAction === 'toggle_play') remoteCtrl.togglePlay();

assert.strictEqual(localMutations, 0, 'ZERO local store mutations allowed in remote_controlling mode');
assert.strictEqual(sentCommands.length, 9);
assert.deepStrictEqual(sentCommands[0], { targetId: 'dev_iphone_99', command: 'pause', value: undefined });
assert.deepStrictEqual(sentCommands[1], { targetId: 'dev_iphone_99', command: 'next', value: undefined });
assert.deepStrictEqual(sentCommands[2], { targetId: 'dev_iphone_99', command: 'previous', value: undefined });
assert.deepStrictEqual(sentCommands[3], { targetId: 'dev_iphone_99', command: 'seek', value: 75 });
assert.deepStrictEqual(sentCommands[4], { targetId: 'dev_iphone_99', command: 'volume', value: 0.85 });
assert.deepStrictEqual(sentCommands[5], { targetId: 'dev_iphone_99', command: 'mute', value: true });
assert.deepStrictEqual(sentCommands[6], { targetId: 'dev_iphone_99', command: 'shuffle', value: true });
assert.deepStrictEqual(sentCommands[7], { targetId: 'dev_iphone_99', command: 'repeat', value: 'all' });
assert.deepStrictEqual(sentCommands[8], { targetId: 'dev_iphone_99', command: 'pause', value: undefined });

// 2. Local mode delegates normally to local store
const localCalls = [];
const localPlayerState = {
  connectMode: 'local',
  remoteDeviceId: null,
  status: 'paused',
  currentEntry: { entry_id: 'e1', title: 'Local Song' },
  durationSec: 240,
  volume: 0.5,
  muted: false,
  shuffle: false,
  repeat: 'off',
  setPlaying: (v) => localCalls.push(['setPlaying', v]),
  nextTrack: (n) => { localCalls.push(['nextTrack', n]); return null; },
  previousTrack: (t) => { localCalls.push(['previousTrack', t]); return { restarted: false, entry: null }; },
  requestSeek: (s) => localCalls.push(['requestSeek', s]),
  setVolume: (v) => localCalls.push(['setVolume', v]),
  toggleMute: () => localCalls.push(['toggleMute']),
  toggleShuffle: () => localCalls.push(['toggleShuffle']),
  cycleRepeat: () => localCalls.push(['cycleRepeat']),
};

const localCtrl = transportMod.createMusicTransportController({
  getPlayerState: () => localPlayerState,
  getConnectState: () => remoteConnectState,
  sendRemoteCommand: async () => {
    throw new Error('Must not send remote command in local mode');
  },
  getLocalPlaybackTimeSec: () => 25,
  now: () => fakeNow,
});

localCtrl.togglePlay();
localCtrl.next();
localCtrl.previous();
localCtrl.seek(90);
localCtrl.setVolume(0.7);
localCtrl.toggleMute();
localCtrl.toggleShuffle();
localCtrl.cycleRepeat();

assert.deepStrictEqual(localCalls, [
  ['setPlaying', true],
  ['nextTrack', false],
  ['previousTrack', 25],
  ['requestSeek', 90],
  ['setVolume', 0.7],
  ['toggleMute'],
  ['toggleShuffle'],
  ['cycleRepeat'],
]);

for (const pending of ['resolving', 'buffering']) {
  localPlayerState.status = pending;
  localCtrl.togglePlay();
  assert.deepEqual(localCalls.pop(), ['setPlaying', false]);
}
localPlayerState.status = 'paused';

// 3. resolveRemoteProgressSec interpolates while playing, freezes when paused, and clamps to duration_sec
const playingDev = {
  position_sec: 40,
  duration_sec: 100,
  is_playing: true,
  received_at_ms: 10_000,
};
assert.strictEqual(transportMod.resolveRemoteProgressSec(playingDev, 15_000), 45);
assert.strictEqual(transportMod.resolveRemoteProgressSec(playingDev, 999_000), 100, 'Must clamp to duration_sec');

const pausedDev = {
  position_sec: 40,
  duration_sec: 100,
  is_playing: false,
  received_at_ms: 10_000,
};
assert.strictEqual(transportMod.resolveRemoteProgressSec(pausedDev, 25_000), 40, 'Must freeze when paused');
assert.strictEqual(transportMod.resolveRemoteProgressSec(null, 25_000), 0);

// 4. playEntries() in useMusicPlayerStore resets connectMode to 'local'
const storeMod = loadTs('frontend-mobile-preview/src/store/useMusicPlayerStore.ts', {
  zustand: {
    create: (initializer) => {
      let state = {};
      const set = (partial) => {
        const next = typeof partial === 'function' ? partial(state) : partial;
        state = { ...state, ...next };
      };
      const get = () => state;
      state = initializer(set, get);
      return { getState: get, setState: set };
    },
  },
  musicOfflineDb: {
    clearLastPlayerSession: async () => undefined,
    getLastPlayerSession: async () => null,
    saveLastPlayerSession: async () => undefined,
  },
  useMusicPreferencesStore: {
    useMusicPreferencesStore: {
      getState: () => ({ openContextOnPlay: false, autoplayEnabled: false, isPrivateSessionActive: () => false }),
    },
  },
});

const store = storeMod.useMusicPlayerStore;
store.getState().setConnectState('remote_controlling', 'dev_iphone_99', 'iPhone');
assert.strictEqual(store.getState().connectMode, 'remote_controlling');
store.getState().playEntries([{ entry_id: 'track_1', kind: 'song', title: 'Local Play' }], 0);
assert.strictEqual(store.getState().connectMode, 'local', 'playEntries() MUST reset connectMode to local');
assert.strictEqual(store.getState().remoteDeviceId, null);
assert.strictEqual(store.getState().remoteDeviceName, null);

// 5. Component & Host Contracts
const barSrc = readRepo('frontend-mobile-preview/src/components/music/player/MusicPlayerBar.tsx');
assert(barSrc.includes('musicTransport.togglePlay()'), 'MusicPlayerBar must route play/pause via musicTransport');
assert(barSrc.includes('resolveRemoteProgressSec'), 'MusicPlayerBar must interpolate remote progress');
assert(barSrc.includes('getRemoteControlledDevice'), 'MusicPlayerBar must resolve controlled remote device');
assert(barSrc.includes("if (!currentEntry && !isRemote) return null;"), 'MusicPlayerBar must stay visible in remote mode even without local currentEntry');
assert(barSrc.includes("setConnectState('local', null, null)"), 'MusicPlayerBar must allow disconnecting remote control');

const engSrc = readRepo('frontend-mobile-preview/src/components/music/player/MusicAudioEngine.tsx');
assert(
  engSrc.includes("connectMode !== 'remote_controlling'"),
  'MusicAudioEngine MediaSession must be inactive during remote_controlling',
);
assert(
  engSrc.includes("connectMode === 'remote_controlling'"),
  'MusicAudioEngine must pause local audio during remote_controlling',
);

const shellSrc = readRepo('frontend-mobile-preview/src/components/music/hub/MusicHubShell.tsx');
assert(shellSrc.includes('musicTransport.togglePlay()'), 'MusicHubShell keyboard shortcuts must use musicTransport');
assert(!shellSrc.includes('musicConnectClient.start()'), 'MusicHubShell must NOT own musicConnectClient lifecycle');
assert(!shellSrc.includes('<MusicDevicePicker'), 'MusicHubShell must NOT render duplicate MusicDevicePicker');

const appSrc = readRepo('frontend-mobile-preview/src/App.tsx');
assert(appSrc.includes('<MusicConnectHost />'), 'App.tsx must mount persistent MusicConnectHost');

const hostSrc = readRepo('frontend-mobile-preview/src/components/music/player/MusicConnectHost.tsx');
assert(hostSrc.includes('musicConnectClient.start()'), 'MusicConnectHost must manage musicConnectClient.start()');
assert(hostSrc.includes('imagex:music-toggle-devices'), 'MusicConnectHost must listen for imagex:music-toggle-devices');
assert(hostSrc.includes('<MusicDevicePicker'), 'MusicConnectHost must render MusicDevicePicker');


// Audit regression check: MusicAudioEngine onCanPlay + cancelCrossfade guards
{
  const engineSrc = fs.readFileSync(
    path.resolve(__dirname, '..', 'frontend-mobile-preview/src/components/music/player/MusicAudioEngine.tsx'),
    'utf8',
  );
  assert.ok(
    engineSrc.includes("ps.connectMode !== 'remote_controlling'"),
    'MusicAudioEngine onCanPlay must guard against remote_controlling',
  );
  assert.ok(
    engineSrc.includes('cancelCrossfade();'),
    'MusicAudioEngine must cancel crossfade on remote_controlling',
  );
}
// Audit regression check: trailing-edge throttle must NOT fire after disconnect
{
  let mode = 'remote_controlling';
  let fakeNow = 1000;
  const sent = [];
  const pendingTimers = [];
  const origSetTimeout = global.setTimeout;
  const origClearTimeout = global.clearTimeout;
  global.setTimeout = (fn) => { pendingTimers.push(fn); return pendingTimers.length; };
  global.clearTimeout = () => {};
  try {
    const ctrl = transportMod.createMusicTransportController({
      getPlayerState: () => ({
        connectMode: mode,
        remoteDeviceId: mode === 'remote_controlling' ? 'dev_iphone_1' : null,
        status: 'paused',
        setPlaying: () => {},
        nextTrack: () => {},
        previousTrack: () => {},
        requestSeek: () => {},
        setVolume: () => {},
        toggleMute: () => {},
        toggleShuffle: () => {},
        cycleRepeat: () => {},
      }),
      getConnectState: () => ({
        connected: true,
        selfDeviceId: 'dev_pc_1',
        devices: [{ device_id: 'dev_iphone_1', label: 'iPhone', kind: 'mobile', is_playing: true, current_title: 'Song B', current_artist: 'Artist', position_sec: 10, duration_sec: 200, volume: 0.5, active_jam_id: null, lease_remaining_sec: 40, received_at_ms: 1000 }],
        awaitingGesture: false,
        pendingHandoffTarget: null,
        lastError: null,
      }),
      sendRemoteCommand: (t, c, v) => { sent.push({ t, c, v, mode }); return Promise.resolve(true); },
      getLocalPlaybackTimeSec: () => 0,
      throttleMs: 150,
      now: () => fakeNow,
    });
    ctrl.setVolume(0.3);
    fakeNow = 1050;
    ctrl.setVolume(0.8); // queued for trailing edge
    mode = 'local'; // user disconnects before 150ms elapses
    fakeNow = 1200;
    for (const fn of pendingTimers) fn();
    assert.equal(sent.length, 1, 'trailing edge command must be suppressed after disconnecting');
    assert.equal(sent[0].v, 0.3);
  } finally {
    global.setTimeout = origSetTimeout;
    global.clearTimeout = origClearTimeout;
  }
}

console.log('PASS: test_music_remote_transport_unit.cjs (remote routing, zero local mutations, progress interpolation, playEntries reset & contracts verified)');
