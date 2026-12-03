/**
 * Phase 9 (U5) Unit Tests: WCAG-Safe Keyboard Shortcuts (`musicKeyboardShortcuts.ts`).
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ts = require(path.resolve(__dirname, '../frontend-mobile-preview/node_modules/typescript'));

function loadTsModule(relPath) {
  const fullPath = path.resolve(__dirname, '..', relPath);
  const src = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
  });
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', transpiled.outputText);
  fn(mod.exports, require, mod);
  return mod.exports;
}

const shortcuts = loadTsModule('frontend-mobile-preview/src/services/musicKeyboardShortcuts.ts');
const { resolveMusicShortcutAction, isEditableTarget, isInteractiveSpaceTarget } = shortcuts;

// 1. Editable target protection
for (const tag of ['INPUT', 'TEXTAREA', 'SELECT']) {
  assert.strictEqual(isEditableTarget({ tagName: tag }), true, `${tag} must be editable`);
  assert.strictEqual(
    resolveMusicShortcutAction({ key: ' ', code: 'Space', target: { tagName: tag } }),
    null,
    `Space must not trigger inside ${tag}`,
  );
  assert.strictEqual(
    resolveMusicShortcutAction({ key: 'e', target: { tagName: tag } }),
    null,
    `'e' must not trigger inside ${tag}`,
  );
}
assert.strictEqual(isEditableTarget({ tagName: 'DIV', isContentEditable: true }), true);
assert.strictEqual(
  resolveMusicShortcutAction({ key: 'k', target: { tagName: 'DIV', isContentEditable: true } }),
  null,
);

// 2. WCAG Space protection on interactive controls
for (const target of [
  { tagName: 'BUTTON' },
  { tagName: 'A' },
  { tagName: 'DIV', getAttribute: (n) => (n === 'role' ? 'button' : null) },
  { tagName: 'DIV', getAttribute: (n) => (n === 'role' ? 'tab' : null) },
  { tagName: 'DIV', getAttribute: (n) => (n === 'role' ? 'slider' : null) },
  { tagName: 'DIV', getAttribute: (n) => (n === 'role' ? 'menuitem' : null) },
  { tagName: 'SPAN', closest: () => ({ tagName: 'BUTTON' }) },
]) {
  assert.strictEqual(isInteractiveSpaceTarget(target), true);
  assert.strictEqual(
    resolveMusicShortcutAction({ key: ' ', code: 'Space', target }),
    null,
    'Space MUST NOT hijack focused interactive element',
  );
}

// Space on neutral body/div triggers toggle_play
assert.strictEqual(
  resolveMusicShortcutAction({ key: ' ', code: 'Space', target: { tagName: 'DIV' } }),
  'toggle_play',
);

// 3. Global non-conflict guarantees: Ctrl/Cmd+K & Ctrl/Cmd+Shift+L
assert.strictEqual(resolveMusicShortcutAction({ key: 'k', ctrlKey: true }), null, 'Ctrl+K must stay free');
assert.strictEqual(resolveMusicShortcutAction({ key: 'k', metaKey: true }), null, 'Cmd+K must stay free');
assert.strictEqual(
  resolveMusicShortcutAction({ key: 'L', ctrlKey: true, shiftKey: true }),
  null,
  'Ctrl+Shift+L must stay untouched for Safe Mode Quick Lock',
);
assert.strictEqual(
  resolveMusicShortcutAction({ key: 'l', metaKey: true, shiftKey: true }),
  null,
  'Cmd+Shift+L must stay untouched for Safe Mode Quick Lock',
);

// 4. Ctrl/Cmd+Shift+B focuses Library Rail, Ctrl/Cmd+Shift+F & '/' focus search
assert.strictEqual(
  resolveMusicShortcutAction({ key: 'B', ctrlKey: true, shiftKey: true }),
  'focus_library_rail',
);
assert.strictEqual(
  resolveMusicShortcutAction({ key: 'b', metaKey: true, shiftKey: true }),
  'focus_library_rail',
);
assert.strictEqual(
  resolveMusicShortcutAction({ key: 'F', ctrlKey: true, shiftKey: true }),
  'focus_search',
);
assert.strictEqual(resolveMusicShortcutAction({ key: '/' }), 'focus_search');

// 5. All canonical playback & navigation keys
const cases = [
  [{ key: 'k' }, 'toggle_play'],
  [{ key: 'ArrowLeft' }, 'seek_back'],
  [{ key: 'ArrowRight' }, 'seek_forward'],
  [{ key: 'ArrowLeft', shiftKey: true }, 'prev_track'],
  [{ key: 'ArrowRight', shiftKey: true }, 'next_track'],
  [{ key: 'ArrowUp' }, 'volume_up'],
  [{ key: 'ArrowDown' }, 'volume_down'],
  [{ key: 'm' }, 'toggle_mute'],
  [{ key: 's' }, 'toggle_shuffle'],
  [{ key: 'r' }, 'cycle_repeat'],
  [{ key: 'q' }, 'toggle_queue'],
  [{ key: 'l' }, 'toggle_lyrics'],
  [{ key: 'L', shiftKey: true }, 'toggle_lyrics_immersive'],
  [{ key: 'e' }, 'toggle_equalizer'],
  [{ key: 'd' }, 'toggle_devices'],
  [{ key: 'i' }, 'toggle_context_panel'],
  [{ key: 'h' }, 'toggle_like'],
  [{ key: '?' }, 'open_help'],
];

for (const [ev, expected] of cases) {
  assert.strictEqual(
    resolveMusicShortcutAction(ev),
    expected,
    `Expected ${JSON.stringify(ev)} -> ${expected}`,
  );
}

console.log('PASS: test_music_shortcuts_unit.cjs (all WCAG & non-conflict assertions passed)');
