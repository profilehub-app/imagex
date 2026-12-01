const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('../frontend-mobile-preview/node_modules/esbuild');
const Module = require('node:module');
const root = path.resolve(__dirname, '../frontend-mobile-preview');
const { outputFiles } = esbuild.buildSync({
  absWorkingDir: root,
  entryPoints: ['src/services/soundEffects.ts'],
  bundle: true, platform: 'node', format: 'cjs', write: false,
});
const bundle = new Module('creator-alert-sounds');
bundle._compile(outputFiles[0].text, 'creator-alert-sounds.cjs');
const { soundEffects } = bundle.exports;
const played = [];
let created = 0;
global.window = {
  AudioContext: class {
    constructor() { created++; this.state = 'running'; this.currentTime = 0; }
    createOscillator() { return { frequency: { setValueAtTime: (v) => played.push(v) }, connect() {}, start() {}, stop() {} }; }
    createGain() { return { gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; }
  },
};
try {
  soundEffects.prepare(false);
  soundEffects.creatorAlertToggle(true, false);
  assert.equal(created, 0);
  soundEffects.prepare(true);
  assert.equal(created, 1);
  assert.deepEqual(played, []);
  soundEffects.creatorAlertToggle(true);
  assert.equal(played.length, 2);
  assert.ok(played[0] < played[1], 'enable uses a rising cue');
  soundEffects.creatorAlertToggle(false);
  assert.equal(played.length, 4);
  assert.ok(played[2] > played[3], 'disable uses a falling cue');
  soundEffects.creatorAlertToggle(false, false);
  assert.equal(played.length, 4);
} finally {
  delete global.window;
}
console.log('Creator alert cues: opt-out, rising enable, falling disable');
