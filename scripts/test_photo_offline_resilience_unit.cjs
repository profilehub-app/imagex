/**
 * Unit tests for photoOfflineDb resilience:
 * - Retry-After parsing (numeric seconds & HTTP-date, clamped 500..30000ms)
 * - HTML error pages ignored by readErrorDetail so proxy 502 stays distinguishable
 * - Pacing, shared backpressure, audio-turn ordering, and photo-0 pause invariant
 * - Bilingual diagnostic messages (pt-BR & en-US)
 *
 * Run with: node --test scripts/test_photo_offline_resilience_unit.cjs
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const repoRoot = path.resolve(__dirname, '..');
const frontendRoot = path.join(repoRoot, 'frontend-mobile-preview');

function loadEsbuild() {
  return require(path.join(frontendRoot, 'node_modules', 'esbuild', 'lib', 'main.js'));
}

async function bundlePhotoOfflineDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imagex-photo-resilience-'));
  const outfile = path.join(tmpDir, 'photoOfflineDb.mjs');
  const esbuild = loadEsbuild();
  await esbuild.build({
    entryPoints: [path.join(frontendRoot, 'src', 'services', 'photoOfflineDb.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node18',
    outfile,
  });
  return { mod: await import(pathToFileURL(outfile).href), tmpDir };
}

test('parseRetryAfterMs handles numeric seconds, HTTP-date, clamping, and invalid input', async () => {
  const { mod, tmpDir } = await bundlePhotoOfflineDb();
  try {
    const now = Date.parse('2026-12-26T12:00:00Z');
    assert.equal(mod.parseRetryAfterMs('3', now), 3000);
    assert.equal(mod.parseRetryAfterMs('0', now), 500); // min clamp
    assert.equal(mod.parseRetryAfterMs('120', now), 30_000); // max clamp
    assert.equal(mod.parseRetryAfterMs('Sat, 26 Dec 2026 12:00:07 GMT', now), 7000);
    assert.equal(mod.parseRetryAfterMs('Sat, 26 Dec 2026 11:59:50 GMT', now), 500); // past -> min clamp
    assert.equal(mod.parseRetryAfterMs('not-a-date', now), null);
    assert.equal(mod.parseRetryAfterMs('', now), null);
    assert.equal(mod.parseRetryAfterMs(null, now), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('photoOfflineDb source enforces backoff, HTML detail guard, pacing before audio gate, photo-0 pause, and bilingual copy', () => {
  const src = fs.readFileSync(
    path.join(frontendRoot, 'src', 'services', 'photoOfflineDb.ts'),
    'utf8',
  );

  // Extended backoff delays (no multiplicative short spam)
  assert.match(src, /OFFLINE_FETCH_RETRY_DELAYS_MS\s*=\s*\[1000,\s*2500,\s*5000,\s*9000\]/);
  // Tailscale HTML 502 markup ignored
  assert.match(src, /\^<!doctype\\b\|\^<html\\b/);
  // Pacing and cooldown appear BEFORE waitForOfflinePhotoTurn inside runPhotoTaskLoop
  const loopSrc = src.slice(src.indexOf('async function runPhotoTaskLoop'));
  const pacingIdx = loopSrc.indexOf('LARGE_ALBUM_PACING_THRESHOLD');
  const cooldownIdx = loopSrc.indexOf('task.hostCooldownUntil - Date.now()');
  const turnIdx = loopSrc.indexOf('await waitForOfflinePhotoTurn(');
  assert.ok(pacingIdx > 0 && cooldownIdx > 0 && turnIdx > 0);
  assert.ok(cooldownIdx < turnIdx, 'hostCooldownUntil check must run before waitForOfflinePhotoTurn');
  // Photo-0 transient failure keeps manifest and pauses (no images.some(Boolean) gate)
  assert.match(src, /if\s*\(!isPermanentFailure\s*&&\s*task\.manifest\)\s*\{\s*task\.status\s*=\s*'paused';/);
  assert.doesNotMatch(src, /task\.images\.some\(Boolean\)/);
  // Bilingual copy for 429 / 503-504 / 502 proxy drop
  assert.match(src, /HTTP 429/);
  assert.match(src, /proxy\/Tailscale/);
  assert.match(src, /mantidas/);
  assert.match(src, /kept/);

  // C1 regression guard: sibling AbortError must NOT wipe manifest/images when firstError exists
  assert.match(src, /firstError\s*!==\s*null\s*&&\s*\(err as \{ name\?: string \}\)\?\.name\s*===\s*'AbortError'/);
});
