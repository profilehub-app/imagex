/**
 * Unit tests for musicDeviceHandoff.ts (Transfer there / Handoff diagnostics & 2-stage ACK).
 * Runs in Node using the frontend TypeScript dependency to transpile the real TypeScript module.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ts = require('../frontend-mobile-preview/node_modules/typescript');

const repoRoot = path.resolve(__dirname, '..');
const handoffPath = path.join(
  repoRoot,
  'frontend-mobile-preview/src/services/musicDeviceHandoff.ts',
);

function loadHandoffModule({ playerStore, fetchImpl, playbackTimeSec = 12.5, timers }) {
  const src = fs.readFileSync(handoffPath, 'utf8');
  const compiled = ts.transpileModule(src, {
    fileName: handoffPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });

  const windowObj = {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const sandbox = {
    module: { exports: {} },
    exports: {},
    console,
    Date,
    Math,
    JSON,
    Promise,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    encodeURIComponent,
    AbortController,
    TextDecoder,
    window: windowObj,
    fetch: fetchImpl,
    localStorage: {
      _m: new Map(),
      getItem(k) { return this._m.get(k) || null; },
      setItem(k, v) { this._m.set(k, String(v)); },
    },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
    require(spec) {
      if (spec.endsWith('useMusicPlayerStore')) {
        return { useMusicPlayerStore: playerStore };
      }
      if (spec.endsWith('useMusicPreferencesStore')) {
        return { useMusicPreferencesStore: { getState: () => ({ deviceLabel: 'Windows PC' }) } };
      }
      if (spec.endsWith('musicSafetySession')) {
        return { registerMusicSafetyCleanup: () => () => {} };
      }
      if (spec.endsWith('MusicAudioEngine')) {
        return { getPlaybackTimeSec: () => playbackTimeSec };
      }
      throw new Error(`Unexpected require: ${spec}`);
    },
  };
  sandbox.exports = sandbox.module.exports;
  vm.runInNewContext(compiled.outputText, sandbox, { filename: handoffPath });
  return sandbox.module.exports;
}

function createFakeTimers() {
  let nextId = 1;
  const active = new Map();
  return {
    active,
    setTimeout(fn, ms) {
      const id = nextId++;
      active.set(id, { fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = active.get(id);
      if (t) t.cleared = true;
      active.delete(id);
    },
    setInterval() { return nextId++; },
    clearInterval() {},
    flushAll() {
      for (const [id, t] of Array.from(active.entries())) {
        active.delete(id);
        if (!t.cleared) t.fn();
      }
    },
  };
}

function createMockStore(initial = {}) {
  const subs = new Set();
  const calls = [];
  const state = {
    currentEntry: { entry_id: 'e1', title: 'Track 1', artist_display: 'Artist 1', recording_id: 'r1' },
    userQueue: [],
    contextQueue: [],
    status: 'playing',
    durationSec: 180,
    volume: 0.8,
    muted: false,
    shuffle: false,
    repeat: 'off',
    activeJamId: null,
    seekRequestNonce: 0,
    connectMode: 'local',
    remoteDeviceId: null,
    remoteDeviceLabel: null,
    ...initial,
    setPlaying(playing) {
      calls.push({ op: 'setPlaying', playing });
      const prev = { ...state };
      state.status = playing ? 'playing' : 'paused';
      for (const fn of subs) fn(state, prev);
    },
    setConnectState(mode, id, label) {
      calls.push({ op: 'setConnectState', mode, id, label });
      const prev = { ...state };
      state.connectMode = mode;
      state.remoteDeviceId = id;
      state.remoteDeviceLabel = label;
      for (const fn of subs) fn(state, prev);
    },
    playEntries(queue, idx) {
      calls.push({ op: 'playEntries', count: queue.length, idx });
      const prev = { ...state };
      state.currentEntry = queue[idx] || null;
      state.status = 'resolving';
      for (const fn of subs) fn(state, prev);
    },
    requestSeek(sec) {
      calls.push({ op: 'requestSeek', sec });
    },
  };
  return {
    calls,
    getState: () => state,
    setState(patch) {
      const prev = { ...state };
      Object.assign(state, patch);
      for (const fn of subs) fn(state, prev);
    },
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}

async function runTests() {
  // Test 1: Timeout constant must remain 5000ms
  {
    const timers = createFakeTimers();
    const store = createMockStore();
    const mod = loadHandoffModule({
      playerStore: store,
      fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
      timers,
    });
    assert.equal(mod.HANDOFF_ACK_TIMEOUT_MS, 5000, 'Timeout must remain 5000ms');
  }

  // Test 2: delivered_subscribers === 0 fails fast without waiting 5s & preserves PC playback
  {
    const timers = createFakeTimers();
    const store = createMockStore({ status: 'playing' });
    const mod = loadHandoffModule({
      playerStore: store,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ accepted: true, delivered_subscribers: 0, handoff_id: 'ho_1' }),
      }),
      timers,
    });
    const client = new mod.MusicConnectClient();
    client.emit({
      connected: true,
      devices: [{ device_id: 'dev_iphone_01', label: 'iPhone', kind: 'mobile', sse_connected: false }],
    });
    const ok = await client.handoffToDevice('dev_iphone_01');
    assert.equal(ok, false);
    assert.equal(client.getState().lastError, 'handoff_target_not_listening');
    assert.equal(client.getState().lastHandoffDiagnostics.deliveredSubscribers, 0);
    assert.equal(timers.active.size, 0, '5s timer must be cancelled immediately');
    assert.equal(store.getState().status, 'playing', 'PC playback must be preserved');
    assert.equal(store.getState().connectMode, 'local', 'PC must stay in local mode');
  }

  // Test 3: Local SSE disconnected fails fast & preserves PC playback
  {
    const timers = createFakeTimers();
    const store = createMockStore({ status: 'playing' });
    let fetchCalled = false;
    const mod = loadHandoffModule({
      playerStore: store,
      fetchImpl: async () => {
        fetchCalled = true;
        return { ok: true, json: async () => ({}) };
      },
      timers,
    });
    const client = new mod.MusicConnectClient();
    const ok = await client.handoffToDevice('dev_iphone_01');
    assert.equal(ok, false);
    assert.equal(fetchCalled, false, 'Should not send handoff when local SSE is disconnected');
    assert.equal(client.getState().lastError, 'handoff_local_sse_disconnected');
    assert.equal(store.getState().status, 'playing');
  }

  // Test 4: Safari awaiting_gesture preserves PC playback until iPhone sends stage: 'playing'
  {
    const timers = createFakeTimers();
    const store = createMockStore({ status: 'playing' });
    let capturedHandoffId = null;
    const mod = loadHandoffModule({
      playerStore: store,
      fetchImpl: async (url, init) => {
        if (url.endsWith('/handoff')) {
          const body = JSON.parse(init.body);
          capturedHandoffId = body.handoff_id;
          return {
            ok: true,
            status: 200,
            json: async () => ({ accepted: true, delivered_subscribers: 1, handoff_id: body.handoff_id }),
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      },
      timers,
    });
    const client = new mod.MusicConnectClient();
    client.emit({
      connected: true,
      devices: [{ device_id: 'dev_iphone_01', label: 'iPhone', kind: 'mobile', sse_connected: true }],
    });

    const p = client.handoffToDevice('dev_iphone_01');
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(capturedHandoffId, 'handoff_id should be captured');

    // Target confirms receipt, then Safari blocks autoplay -> awaiting_gesture
    client.handleSseEvent('remote_command', {
      from_device_id: 'dev_iphone_01',
      command: 'handoff_ack',
      value: { handoff_id: capturedHandoffId, stage: 'received' },
    });
    client.handleSseEvent('remote_command', {
      from_device_id: 'dev_iphone_01',
      command: 'handoff_ack',
      value: { handoff_id: capturedHandoffId, stage: 'awaiting_gesture' },
    });

    const ok = await p;
    assert.equal(ok, false, 'Not switched yet while awaiting tap on iPhone');
    assert.equal(client.getState().lastError, null, 'awaiting_gesture must NOT show timeout error');
    assert.equal(client.getState().awaitingRemoteGestureTarget.deviceId, 'dev_iphone_01');
    assert.equal(store.getState().status, 'playing', 'PC MUST keep playing until iPhone plays');
    assert.equal(store.getState().connectMode, 'local', 'PC MUST stay local until iPhone plays');
    assert.equal(timers.active.size, 0, '5s timeout must be cleared once awaiting_gesture arrived');

    // User taps Play on iPhone -> iPhone sends stage: 'playing'
    client.handleSseEvent('remote_command', {
      from_device_id: 'dev_iphone_01',
      command: 'handoff_ack',
      value: { handoff_id: capturedHandoffId, stage: 'playing' },
    });

    assert.equal(store.getState().status, 'paused', 'PC MUST pause now that iPhone started playing');
    assert.equal(store.getState().connectMode, 'remote_controlling');
    assert.equal(store.getState().remoteDeviceId, 'dev_iphone_01');
    assert.equal(client.getState().awaitingRemoteGestureTarget, null);
  }

  // Test 5: delivered_subscribers === 1 + stage: 'received' only -> 5s timeout emits handoff_playback_not_started
  {
    const timers = createFakeTimers();
    const store = createMockStore({ status: 'playing' });
    let capturedHandoffId = null;
    const mod = loadHandoffModule({
      playerStore: store,
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        capturedHandoffId = body.handoff_id;
        return {
          ok: true,
          status: 200,
          json: async () => ({ accepted: true, delivered_subscribers: 1, handoff_id: body.handoff_id }),
        };
      },
      timers,
    });
    const client = new mod.MusicConnectClient();
    client.emit({
      connected: true,
      devices: [{ device_id: 'dev_iphone_01', label: 'iPhone', kind: 'mobile', sse_connected: true }],
    });
    const p = client.handoffToDevice('dev_iphone_01');
    await Promise.resolve();
    await Promise.resolve();
    client.handleSseEvent('remote_command', {
      from_device_id: 'dev_iphone_01',
      command: 'handoff_ack',
      value: { handoff_id: capturedHandoffId, stage: 'received' },
    });
    timers.flushAll();
    const ok = await p;
    assert.equal(ok, false);
    assert.equal(client.getState().lastError, 'handoff_playback_not_started');
    assert.equal(store.getState().status, 'playing');
  }

  // Test 6: Target (iPhone) side: does NOT send stage: 'playing' until audio actually plays; sends awaiting_gesture on NotAllowedError
  {
    const timers = createFakeTimers();
    const store = createMockStore({ status: 'idle' });
    const sentCommands = [];
    const mod = loadHandoffModule({
      playerStore: store,
      fetchImpl: async (url, init) => {
        if (url.endsWith('/command')) {
          sentCommands.push(JSON.parse(init.body));
        }
        return { ok: true, status: 200, json: async () => ({ accepted: true, delivered_subscribers: 1 }) };
      },
      timers,
    });
    const client = new mod.MusicConnectClient();
    client.handleSseEvent('handoff', {
      payload: {
        from_device_id: 'dev_pc_0001',
        handoff_id: 'ho_rx_1',
        position_sec: 10,
        is_playing: true,
        shuffle: false,
        repeat: 'off',
        current_index: 0,
        queue: [{ entry_id: 'e1', title: 'Track 1' }],
      },
    });

    // Immediately after receiving handoff, store is 'resolving' -> only 'received' sent, NOT 'playing'
    assert.equal(sentCommands.length, 1);
    assert.equal(sentCommands[0].command, 'handoff_ack');
    assert.equal(sentCommands[0].value.stage, 'received');

    // Safari throws NotAllowedError -> notifyAutoplayBlocked()
    client.notifyAutoplayBlocked();
    assert.equal(client.getState().awaitingGesture, true);
    assert.equal(sentCommands.length, 2);
    assert.equal(sentCommands[1].value.stage, 'awaiting_gesture');

    // User taps Play -> status transitions to 'playing'
    store.setState({ status: 'playing' });
    client.checkPendingIncomingHandoff('playing');
    assert.equal(client.getState().awaitingGesture, false);
    assert.equal(sentCommands.length, 3);
    assert.equal(sentCommands[2].value.stage, 'playing');
  }

  console.log('ALL 6 HANDOFF UNIT TESTS PASSED');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
