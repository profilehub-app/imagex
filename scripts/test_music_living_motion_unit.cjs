/**
 * Unit & Contract Test: Engine Hibrida Viva (emitContagiousWave download/error tones,
 * 240ms cooldown, reduced-motion & audio mute guards, and MusicDownloadButton triggers).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function transpile(relPath) {
  const fullPath = path.join(ROOT, relPath);
  const src = fs.readFileSync(fullPath, 'utf8');
  try {
    const ts = require('../frontend-mobile-preview/node_modules/typescript');
    return ts.transpileModule(src, {
      fileName: fullPath,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        jsx: ts.JsxEmit.React,
      },
    }).outputText;
  } catch {
    const babel = require('/usr/share/nodejs/@babel/core');
    const isTsx = relPath.endsWith('.tsx');
    const presets = [
      ['/usr/share/nodejs/@babel/preset-typescript', { isTSX: isTsx, allExtensions: true }],
    ];
    if (isTsx) presets.push(['/usr/share/nodejs/@babel/preset-react', { runtime: 'classic' }]);
    return babel.transformSync(src, {
      filename: fullPath,
      presets,
      plugins: ['/usr/share/nodejs/@babel/plugin-transform-modules-commonjs'],
    }).code;
  }
}

function loadModule(relPath, deps) {
  const code = transpile(relPath);
  const mod = { exports: {} };
  new Function('exports', 'module', 'require', code)(mod.exports, mod, (id) => {
    if (Object.prototype.hasOwnProperty.call(deps, id)) return deps[id];
    throw new Error(`Unexpected dependency "${id}" from ${relPath}`);
  });
  return mod.exports;
}

// ── Minimal DOM & timer harness ──────────────────────────────────────────────
function createClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    contains: (c) => set.has(c),
    toArray: () => Array.from(set),
  };
}

function createMockElement(tag, classes = [], rect = { left: 0, top: 0, width: 44, height: 44 }) {
  const el = {
    tagName: tag.toUpperCase(),
    classList: createClassList(classes),
    get className() {
      return el.classList.toArray().join(' ');
    },
    set className(val) {
      el.classList = createClassList(String(val || '').split(/\s+/).filter(Boolean));
    },
    children: [],
    parentElement: null,
    style: {
      props: {},
      setProperty(k, v) {
        this.props[k] = v;
      },
      removeProperty(k) {
        delete this.props[k];
      },
    },
    attrs: {},
    textContent: '',
    animations: [],
    setAttribute(k, v) {
      this.attrs[k] = v;
    },
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    },
    insertBefore(child, _ref) {
      child.parentElement = this;
      this.children.unshift(child);
      return child;
    },
    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
      this.parentElement = null;
    },
    getBoundingClientRect() {
      return rect;
    },
    animate(keyframes, options) {
      const anim = { keyframes, options, cancelled: false, cancel() { this.cancelled = true; }, onfinish: null };
      this.animations.push(anim);
      return anim;
    },
    addEventListener() {},
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    closest(selector) {
      let cur = this;
      while (cur) {
        if (selector === '.music-slot-wrap' && cur.classList.contains('music-slot-wrap')) return cur;
        if (selector === '[data-music-wave-host]' && cur.attrs['data-music-wave-host'] !== undefined) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(selector) {
      const queue = [...this.children];
      const parts = selector.split(',').map((s) => s.trim());
      while (queue.length) {
        const node = queue.shift();
        for (const p of parts) {
          if (p.startsWith('.') && node.classList.contains(p.slice(1))) return node;
          if (p === 'button' && node.tagName === 'BUTTON') return node;
        }
        queue.push(...node.children);
      }
      return null;
    },
    querySelectorAll(selector) {
      const out = [];
      const queue = [...this.children];
      while (queue.length) {
        const node = queue.shift();
        if (selector === '.music-slot-wrap' && node.classList.contains('music-slot-wrap')) out.push(node);
        queue.push(...node.children);
      }
      return out;
    },
  };
  return el;
}

let fakeNow = 1000;
let reducedMotion = false;
let disableAllAnimations = false;
let soundEnabled = true;
let playerStatus = 'paused';
const scheduledTimers = [];
let nextTimerId = 1;
const soundCalls = [];

global.performance = { now: () => fakeNow };
global.document = {
  createElement: (tag) => createMockElement(tag),
};
global.window = {
  matchMedia: () => ({ matches: reducedMotion }),
  setTimeout: (fn, delay) => {
    const id = nextTimerId++;
    scheduledTimers.push({ id, fn, delay, cleared: false });
    return id;
  },
  clearTimeout: (id) => {
    const t = scheduledTimers.find((item) => item.id === id);
    if (t) t.cleared = true;
  },
};

function flushTimers(maxDelay = Infinity) {
  const due = scheduledTimers.filter((t) => !t.cleared && t.delay <= maxDelay);
  for (const t of due) {
    t.cleared = true;
    t.fn();
  }
}

const motion = loadModule('frontend-mobile-preview/src/components/music/hub/parts/musicLivingMotion.ts', {
  '../../../../services/soundEffects': {
    soundEffects: {
      heartLike: (active) => soundCalls.push({ fn: 'heartLike', active }),
      livingAction: (kind, active) => soundCalls.push({ fn: 'livingAction', kind, active }),
    },
  },
  '../../../../store/useAppStore': {
    useAppStore: { getState: () => ({ settings: { disableAllAnimations, soundEnabled } }) },
  },
  '../../../../store/useMusicPlayerStore': {
    useMusicPlayerStore: { getState: () => ({ status: playerStatus }) },
  },
});

function buildActionBarFixture() {
  const host = createMockElement('div', ['music-hero'], { left: 0, top: 0, width: 420, height: 120 });
  host.setAttribute('data-music-wave-host', 'true');
  const slot1 = createMockElement('span', ['music-slot-wrap'], { left: 10, top: 20, width: 44, height: 44 });
  const originBtn = createMockElement('button', ['music-btn-3d'], { left: 10, top: 20, width: 44, height: 44 });
  const originShell = createMockElement('span', ['music-btn-shell'], { left: 10, top: 20, width: 44, height: 44 });
  const originFx = createMockElement('span', ['music-fx-layer'], { left: 10, top: 20, width: 20, height: 20 });
  originShell.appendChild(originFx);
  originBtn.appendChild(originShell);
  slot1.appendChild(originBtn);

  const slot2 = createMockElement('span', ['music-slot-wrap'], { left: 70, top: 20, width: 44, height: 44 });
  const neighborBtn = createMockElement('button', ['music-btn-3d'], { left: 70, top: 20, width: 44, height: 44 });
  const neighborShell = createMockElement('span', ['music-btn-shell'], { left: 70, top: 20, width: 44, height: 44 });
  neighborBtn.appendChild(neighborShell);
  slot2.appendChild(neighborBtn);

  host.appendChild(slot1);
  host.appendChild(slot2);
  return { host, originBtn, originFx, neighborShell, slot2 };
}

// 1. emitContagiousWave('download') emits emerald aura + blush, zero mini-hearts
{
  const { host, originBtn, neighborShell } = buildActionBarFixture();
  fakeNow = 2000;
  motion.emitContagiousWave(originBtn, 'download');
  const backdrop = host.children.find((c) => c.classList.contains('music-wave-backdrop'));
  assert.ok(backdrop, 'wave backdrop must be created');
  assert.equal(backdrop.children.length, 1);
  assert.ok(backdrop.children[0].classList.contains('music-aura-download'));
  assert.equal(originBtn.children.filter((c) => c.classList.contains('music-mini-heart')).length, 0);

  // Trigger neighbor blush start timer (before end timer)
  flushTimers(200);
  assert.ok(neighborShell.classList.contains('music-blush-download'));
  flushTimers(1000);
  assert.ok(!neighborShell.classList.contains('music-blush-download'));
}

// 2. Cooldown (~240ms) throttles back-to-back 'download' waves, allows after >=240ms,
//    and NEVER swallows a critical transition to 'error'
{
  const { host, originBtn } = buildActionBarFixture();
  fakeNow = 5000;
  motion.emitContagiousWave(originBtn, 'download');
  const backdrop = host.children.find((c) => c.classList.contains('music-wave-backdrop'));
  assert.equal(backdrop.children.length, 1);

  // 100ms later: second 'download' must be suppressed by ~240ms cooldown
  fakeNow = 5100;
  motion.emitContagiousWave(originBtn, 'download');
  assert.equal(backdrop.children.length, 1, 'duplicate download wave within 240ms should be throttled');

  // 150ms later (still within 240ms of first): critical transition to 'error' MUST pass!
  fakeNow = 5150;
  motion.emitContagiousWave(originBtn, 'error');
  assert.equal(backdrop.children.length, 2, 'critical error wave must not be swallowed by download cooldown');
  assert.ok(backdrop.children[1].classList.contains('music-aura-error'));
  assert.equal(
    originBtn.children.filter((c) => c.classList.contains('music-mini-heart')).length,
    0,
    'error wave must NEVER spawn mini-hearts',
  );

  // Immediate duplicate 'error' within 240ms IS throttled
  fakeNow = 5200;
  motion.emitContagiousWave(originBtn, 'error');
  assert.equal(backdrop.children.length, 2, 'duplicate error wave within 240ms should be throttled');

  // After 240ms passes, next 'download' wave emits cleanly
  fakeNow = 5500;
  motion.emitContagiousWave(originBtn, 'download');
  assert.equal(backdrop.children.length, 3);
  assert.ok(backdrop.children[2].classList.contains('music-aura-download'));
}

// 3. 'love' wave still spawns mini-hearts (zero regression)
{
  const { originBtn } = buildActionBarFixture();
  fakeNow = 8000;
  motion.emitContagiousWave(originBtn, 'love');
  assert.equal(originBtn.children.filter((c) => c.classList.contains('music-mini-heart')).length, 4);
}

// 4. Accessibility & audio mute guards
{
  const { host, originBtn, originFx } = buildActionBarFixture();
  reducedMotion = true;
  fakeNow = 9000;
  motion.emitContagiousWave(originBtn, 'download');
  motion.triggerDownloadErrorShake(originBtn);
  assert.equal(host.children.find((c) => c.classList.contains('music-wave-backdrop')), undefined);
  assert.ok(!originFx.classList.contains('music-dl-shake'));

  reducedMotion = false;
  disableAllAnimations = true;
  fakeNow = 9500;
  motion.emitContagiousWave(originBtn, 'error');
  assert.equal(host.children.find((c) => c.classList.contains('music-wave-backdrop')), undefined);
  disableAllAnimations = false;

  // UI sound stays muted while music player is actively playing
  soundCalls.length = 0;
  playerStatus = 'playing';
  motion.playMusicUiSound('save', true);
  assert.equal(soundCalls.length, 0, 'UI sound must remain muted during music playback');

  playerStatus = 'paused';
  motion.playMusicUiSound('save', true);
  assert.equal(soundCalls.length, 1);
}

// 5. MusicDownloadButton lifecycle & pulse triggers
{
  const recorded = [];
  const fakeButtonEl = createMockElement('button', ['music-btn-3d']);

  // Lightweight React hooks harness to drive MusicDownloadButton across re-renders
  const refs = [];
  const effects = [];
  let refIdx = 0;
  let effectIdx = 0;

  const FakeReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useRef: (initial) => {
      const idx = refIdx++;
      if (refs.length <= idx) refs.push({ current: initial });
      return refs[idx];
    },
    useLayoutEffect: () => {},
    useEffect: (fn, deps) => {
      const idx = effectIdx++;
      const prev = effects[idx];
      const changed = !prev || !deps || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      effects[idx] = { fn, deps, run: changed };
    },
  };

  const iconStub = () => null;
  const { MusicDownloadButton } = loadModule(
    'frontend-mobile-preview/src/components/music/hub/parts/MusicActionButton.tsx',
    {
      react: Object.assign(FakeReact, { default: FakeReact }),
      'lucide-react': {
        AlertCircle: iconStub,
        Check: iconStub,
        Download: iconStub,
        Heart: iconStub,
        Loader2: iconStub,
        Pause: iconStub,
        Play: iconStub,
      },
      './musicLivingMotion': {
        animateButtonWidthChange: () => 44,
        emitContagiousWave: (_el, kind) => recorded.push(`wave:${kind}`),
        isMusicMotionDisabled: () => false,
        playMusicUiSound: (kind, active) => recorded.push(`sound:${kind}:${active}`),
        spawnDownloadSparks: () => recorded.push('sparks'),
        spawnHeartHalo: () => recorded.push('halo'),
        triggerDownloadErrorShake: () => recorded.push('shake'),
      },
    },
  );

  function renderDownloadBtn(props) {
    refIdx = 0;
    effectIdx = 0;
    MusicDownloadButton(props);
    if (refs[0] && refs[0].current === null) refs[0].current = fakeButtonEl;
    for (const eff of effects) {
      if (eff.run) {
        eff.run = false;
        eff.fn();
      }
    }
  }

  // Initial mount in idle: zero side effects
  renderDownloadBtn({ state: 'idle', successPulseKey: 0, errorPulseKey: 0 });
  assert.deepEqual(recorded, []);

  // Start downloading (idle -> downloading): emits 'save' wave immediately
  renderDownloadBtn({ state: 'downloading', progress: 0.1, successPulseKey: 0, errorPulseKey: 0 });
  assert.deepEqual(recorded, ['wave:save']);

  // Track 1 saved during batch (successPulseKey 0 -> 1): emits 'download' wave
  recorded.length = 0;
  renderDownloadBtn({ state: 'downloading', progress: 0.5, successPulseKey: 1, errorPulseKey: 0 });
  assert.deepEqual(recorded, ['wave:download']);

  // Track 2 fails during batch (errorPulseKey 0 -> 1): emits 'error' wave + shake
  recorded.length = 0;
  renderDownloadBtn({ state: 'downloading', progress: 0.5, successPulseKey: 1, errorPulseKey: 1 });
  assert.deepEqual(recorded, ['wave:error', 'shake']);

  // Batch transitions to complete (downloading -> complete): sound + download wave + sparks
  recorded.length = 0;
  renderDownloadBtn({ state: 'complete', progress: null, successPulseKey: 2, errorPulseKey: 1 });
  assert.ok(recorded.includes('sound:save:true'));
  assert.ok(recorded.includes('wave:download'));
  assert.ok(recorded.includes('sparks'));

  // Retry transition to error state: emits 'error' wave + shake
  recorded.length = 0;
  renderDownloadBtn({ state: 'error', progress: null, successPulseKey: 2, errorPulseKey: 1 });
  assert.deepEqual(recorded, ['wave:error', 'shake']);

  // Retry from error -> downloading: emits 'save' wave
  recorded.length = 0;
  renderDownloadBtn({ state: 'downloading', progress: 0.2, successPulseKey: 2, errorPulseKey: 1 });
  assert.deepEqual(recorded, ['wave:save']);
}

// 6. CSS tokens & MusicRelease wiring contract check
{
  const css = fs.readFileSync(path.join(ROOT, 'frontend-mobile-preview/src/components/music/music-hub.css'), 'utf8');
  assert.match(css, /\.music-aura-download\s*\{[\s\S]*52,\s*211,\s*153[\s\S]*16,\s*185,\s*129/);
  assert.match(css, /\.music-aura-error\s*\{[\s\S]*251,\s*113,\s*133[\s\S]*244,\s*63,\s*94/);
  assert.match(css, /\.music-blush-download\s*\{[\s\S]*#34d399[\s\S]*#10b981/);
  assert.match(css, /\.music-blush-error\s*\{[\s\S]*#fb7185[\s\S]*#f43f5e/);

  const releaseTsx = fs.readFileSync(
    path.join(ROOT, 'frontend-mobile-preview/src/components/music/hub/screens/MusicRelease.tsx'),
    'utf8',
  );
  assert.match(releaseTsx, /successPulseKey=\{batchSavedCount\}/);
  assert.match(releaseTsx, /errorPulseKey=\{batchFailedCount\}/);
}

console.log('PASS: test_music_living_motion_unit.cjs (all living motion, cooldown, a11y & download button triggers verified)');
