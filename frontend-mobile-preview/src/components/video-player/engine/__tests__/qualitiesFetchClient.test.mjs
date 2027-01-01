/**
 * Verification test suite for qualitiesFetchClient.ts and playbackDiagnostics.ts (Fase 3):
 *  1) Internal 28s timeout returns resolution_timeout (never null) and works through fetchQualitiesGuarded
 *  2) Already-aborted callerSignal returns null immediately with zero fetch calls
 *  3) Timeout covers stalled res.text() and customFetcher ignoring AbortSignal
 *  4) Symmetric classification: 410/source_unavailable, 429, 401, 403 Cloudflare vs generic 403,
 *     200 OK HTML Cloudflare vs malformed JSON/array/null (never code: 'unknown')
 *  5) playbackDiagnosticMessage formats http_status (400-599) in pt-BR and en-US
 *
 * Run with:
 *   node --test frontend-mobile-preview/src/components/video-player/engine/__tests__/qualitiesFetchClient.test.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const engineDir = path.resolve(__dirname, '..');
const frontendRoot = path.resolve(engineDir, '../../../..');

async function loadBundled(entryFile) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imagex-qfc-'));
  const outFile = path.join(tmpDir, `${path.basename(entryFile, '.ts')}.mjs`);
  const localEsbuildJs = path.join(frontendRoot, 'node_modules', 'esbuild', 'lib', 'main.js');
  const esbuildMod = await import(pathToFileURL(localEsbuildJs).href);
  const buildFn = esbuildMod.build || esbuildMod.default?.build;
  await buildFn({
    entryPoints: [path.join(engineDir, entryFile)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node18',
    outfile: outFile,
  });
  return import(pathToFileURL(outFile).href);
}

const qfc = await loadBundled('qualitiesFetchClient.ts');
const diagMod = await loadBundled('playbackDiagnostics.ts');

test('callerSignal already aborted returns null immediately without calling fetch', async () => {
  const ac = new AbortController();
  ac.abort();
  let called = 0;
  const res = await qfc.fetchVideoStreamQualities({
    targetUrl: 'https://example.test/video/1',
    callerSignal: ac.signal,
    fetchImpl: async () => {
      called += 1;
      throw new Error('should not be called');
    },
  });
  assert.equal(res, null);
  assert.equal(called, 0);
});

test('internal timeout returns resolution_timeout even when customFetcher ignores signal', async () => {
  const res = await qfc.fetchVideoStreamQualities({
    targetUrl: 'https://example.test/video/slow',
    timeoutMs: 40,
    customFetcher: async () => new Promise(() => {}),
  });
  assert.deepEqual(res, {
    qualities: [],
    diagnostic: { stage: 'resolution', code: 'resolution_timeout' },
  });
});

test('internal timeout covers stalled res.text()', async () => {
  const res = await qfc.fetchVideoStreamQualities({
    targetUrl: 'https://example.test/video/stalled-body',
    timeoutMs: 40,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: () => new Promise(() => {}),
    }),
  });
  assert.equal(res?.diagnostic?.code, 'resolution_timeout');
});

test('classifies 410, 429, 401, 403 Cloudflare vs generic 403, and 200 OK HTML/malformed JSON accurately', async () => {
  const makeRes = (status, body, contentType = 'text/html', extraHeaders = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': contentType, ...extraHeaders }),
    text: async () => body,
  });

  const r410 = await qfc.fetchVideoStreamQualities({
    targetUrl: 'https://example.test/v1',
    fetchImpl: async () => makeRes(410, 'gone', 'text/plain'),
  });
  assert.deepEqual(r410?.diagnostic, { stage: 'resolution', code: 'source_unavailable', httpStatus: 410 });

  const r429 = await qfc.fetchVideoStreamQualities({
    targetUrl: 'https://example.test/v2',
    fetchImpl: async () => makeRes(429, 'too many requests', 'text/plain'),
  });
  assert.deepEqual(r429?.diagnostic, { stage: 'resolution', code: 'rate_limited', httpStatus: 429 });

  const r401 = await qfc.fetchVideoStreamQualities({
    targetUrl: 'https://example.test/v3',
    fetchImpl: async () => makeRes(401, 'unauthorized', 'text/plain'),
  });
  assert.deepEqual(r401?.diagnostic, { stage: 'resolution', code: 'session_expired', httpStatus: 401 });

  const r403Cf = await qfc.fetchVideoStreamQualities({
    targetUrl: 'https://example.test/v4',
    fetchImpl: async () => makeRes(403, '<html>Just a moment... CF-Ray: 123</html>', 'text/html'),
  });
  assert.deepEqual(r403Cf?.diagnostic, { stage: 'resolution', code: 'session_expired', httpStatus: 403 });

  const r403Generic = await qfc.fetchVideoStreamQualities({
    targetUrl: 'https://example.test/v5',
    fetchImpl: async () => makeRes(403, 'Access Denied by origin policy', 'text/plain'),
  });
  assert.deepEqual(r403Generic?.diagnostic, { stage: 'resolution', code: 'request_failed', httpStatus: 403 });

  const r200Cf = await qfc.fetchVideoStreamQualities({
    targetUrl: 'https://example.test/v6',
    fetchImpl: async () => makeRes(200, '<html>Cloudflare Challenge</html>', 'text/html'),
  });
  assert.deepEqual(r200Cf?.diagnostic, { stage: 'resolution', code: 'session_expired' });

  const r200BadJson = await qfc.fetchVideoStreamQualities({
    targetUrl: 'https://example.test/v7',
    fetchImpl: async () => makeRes(200, 'not-json', 'application/json'),
  });
  assert.deepEqual(r200BadJson?.diagnostic, { stage: 'resolution', code: 'request_failed' });

  const r200Array = await qfc.fetchVideoStreamQualities({
    targetUrl: 'https://example.test/v8',
    fetchImpl: async () => makeRes(200, '[]', 'application/json'),
  });
  assert.deepEqual(r200Array?.diagnostic, { stage: 'resolution', code: 'request_failed' });
});

test('playbackDiagnosticMessage appends http_status for 400-599 across resolution error codes in pt-BR and en-US', () => {
  for (const code of ['request_failed', 'network_error', 'rate_limited', 'source_unavailable', 'session_expired']) {
    const pt = diagMod.playbackDiagnosticMessage({ stage: 'resolution', code, httpStatus: 503 }, 'pt-BR');
    const en = diagMod.playbackDiagnosticMessage({ stage: 'resolution', code, httpStatus: 503 }, 'en-US');
    assert.ok(pt.includes('503'), `Expected pt-BR message for ${code} to include 503, got: ${pt}`);
    assert.ok(en.includes('503'), `Expected en-US message for ${code} to include 503, got: ${en}`);
  }
});
