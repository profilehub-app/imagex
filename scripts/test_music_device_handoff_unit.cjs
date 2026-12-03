/**
 * Phase 12 (U8) Unit Tests: IMAGEX Connect Handoff Payload, SSE Parser, Pull Banner & DevicePicker.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ts = require(path.resolve(__dirname, '../frontend-mobile-preview/node_modules/typescript'));

function readRepo(relPath) {
  return fs.readFileSync(path.resolve(__dirname, '..', relPath), 'utf8');
}

function loadTs(relPath) {
  const src = readRepo(relPath);
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
  });
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', transpiled.outputText);
  fn(mod.exports, () => ({ registerMusicSafetyCleanup: () => () => {} }), mod);
  return mod.exports;
}

const connectMod = loadTs('frontend-mobile-preview/src/services/musicDeviceHandoff.ts');

// 1. buildHandoffPayload enforces 200-item cap & preserves priority (current + userQueue + contextQueue)
const makeEntry = (id) => ({ entry_id: id, kind: 'song', title: `Song ${id}` });
const bigContext = Array.from({ length: 240 }, (_, i) => makeEntry(`ctx_${i}`));
const payload = connectMod.buildHandoffPayload(
  'dev_self_001',
  {
    currentEntry: makeEntry('cur'),
    userQueue: [makeEntry('u1'), makeEntry('u2')],
    contextQueue: bigContext,
    status: 'playing',
    shuffle: true,
    repeat: 'all',
  },
  37.46,
);
assert(payload, 'Payload must be built when currentEntry exists');
assert.strictEqual(payload.queue.length, 200, 'Handoff queue MUST be capped at 200 items');
assert.strictEqual(payload.queue[0].entry_id, 'cur');
assert.strictEqual(payload.queue[1].entry_id, 'u1');
assert.strictEqual(payload.queue[2].entry_id, 'u2');
assert.strictEqual(payload.position_sec, 37.5);
assert.strictEqual(payload.is_playing, true);

// 2. parseSseFrames handles multi-frame chunks, comments & partial trailing buffers
const parsed = connectMod.parseSseFrames(
  ': keepalive\n\nevent: connected\ndata: {"device_id":"d1"}\n\nevent: safe_mode_revoke\ndata: {"reason":"safe_mode"}\n\nevent: partial\ndata: {"incomp',
);
assert.strictEqual(parsed.frames.length, 2);
assert.strictEqual(parsed.frames[0].event, 'connected');
assert.strictEqual(parsed.frames[0].data.device_id, 'd1');
assert.strictEqual(parsed.frames[1].event, 'safe_mode_revoke');
assert(parsed.rest.includes('event: partial'));

// 3. findActiveRemotePlaybackDevice selects another playing LAN device (never self)
const remote = connectMod.findActiveRemotePlaybackDevice(
  [
    { device_id: 'dev_self', label: 'My Phone', is_playing: true, current_title: 'Local' },
    { device_id: 'dev_pc', label: 'PC Sala', is_playing: true, current_title: 'Remote Song' },
  ],
  'dev_self',
);
assert(remote && remote.device_id === 'dev_pc');

// 4. Contracts: Safe Mode cleanup registration, 5s ACK, awaiting_gesture, setSinkId & AirPlay
const handoffSrc = readRepo('frontend-mobile-preview/src/services/musicDeviceHandoff.ts');
assert(handoffSrc.includes('registerMusicSafetyCleanup'), 'Connect client must register Safe Mode cleanup');
assert(handoffSrc.includes('HANDOFF_ACK_TIMEOUT_MS = 5_000'), 'Connect client must enforce 5s ACK timeout');
assert(handoffSrc.includes('awaitingGesture'), 'Connect client must surface awaiting_gesture');

const pickerSrc = readRepo('frontend-mobile-preview/src/components/music/player/MusicDevicePicker.tsx');
assert(pickerSrc.includes('supportsSetSinkId'), 'DevicePicker must detect setSinkId');
assert(pickerSrc.includes('webkitShowPlaybackTargetPicker'), 'DevicePicker must support Safari AirPlay');
assert(pickerSrc.includes("screen: 'jam'"), 'DevicePicker must expose Jam session entry point');

const barSrc = readRepo('frontend-mobile-preview/src/components/music/player/MusicPlayerBar.tsx');
assert(barSrc.includes('showPullBanner'), 'PlayerBar must render Pull Banner');
assert(barSrc.includes('awaitingGesture'), 'PlayerBar must render awaiting_gesture 1-tap play pill');

console.log('PASS: test_music_device_handoff_unit.cjs (200-cap, SSE parser, 5s ACK, Pull banner & Safe Mode verified)');
