// Synthetic data only; no Sentry project, network or personal library.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./profile_hub_test_loader.cjs');
const {
  sanitizeSentryEvent,
  sanitizeFrameFilename,
  classifyErrorCategory,
} = require('../frontend-mobile-preview/src/services/sentryPrivacy.ts');

test('automatic error reports exclude private event fields and respect opt-out', () => {
  const event = {
    event_id: 'fixture-id', release: '5.7.0', timestamp: 1,
    user: { email: 'private@example.invalid' },
    request: { url: 'https://example.invalid/private-profile?token=secret', cookies: 'secret' },
    message: 'private-title', extra: { library: 'private-content' },
    breadcrumbs: [{ message: 'private-url' }],
    exception: { values: [{ type: 'TypeError', value: 'private-title', stacktrace: { frames: [
      { filename: 'C:/private/folder/file.js', function: 'privateContent', lineno: 12, colno: 3 },
    ] } }] },
  };
  assert.equal(sanitizeSentryEvent(event, false), null);
  const clean = sanitizeSentryEvent(event, true);
  const serialized = JSON.stringify(clean);
  assert.doesNotMatch(serialized, /private|secret|example\.invalid|file\.js/);
  assert.equal(clean.exception.values[0].type, 'TypeError');
  assert.equal(clean.exception.values[0].stacktrace.frames[0].lineno, 12);
  assert.equal(clean.exception.values[0].stacktrace.frames[0].filename, 'application');
  assert.equal(clean.user.ip_address, null);
  assert.equal(clean.release, '5.7.0');
});

test('automatic error reports preserve actionable non-PII technical diagnostics', () => {
  const event = {
    event_id: 'diag-1',
    release: '6.2.0',
    timestamp: 1700000000,
    tags: {
      module: 'timeline',
      operation: 'timeline.refresh',
      screen: 'timeline',
      platform: 'ios_webkit',
      viewport: 'mobile',
      http_status: '502',
      unsafe_user_tag: 'https://secret.invalid/video',
    },
    contexts: {
      diagnostics: {
        screen: 'timeline',
        platform: 'ios_webkit',
        viewport: 'mobile',
        online: true,
        pwa_standalone: true,
        http_status: 502,
        error_code: 'upstream_timeout',
        leaked_title: 'Private Creator Video',
      },
    },
    breadcrumbs: [
      { category: 'nav', message: 'screen.timeline', timestamp: 1 },
      { category: 'op', message: 'timeline.refresh', timestamp: 2, data: { http_status: 502, url: 'https://secret.invalid/x' } },
      { category: 'op', message: 'https://secret.invalid/leaked-crumb', timestamp: 3 },
    ],
    exception: {
      values: [{
        type: 'TypeError',
        value: "Cannot read properties of undefined (reading 'length') at https://secret.invalid/user",
        stacktrace: {
          frames: [
            { filename: 'http://192.168.50.113:8100/assets/index-DBa1sT1z.js?v=1', function: 'secretCreatorFn', lineno: 42, colno: 18 },
            { filename: 'C:/Users/jardi/Desktop/secret.js', lineno: 9, colno: 1 },
          ],
        },
      }],
    },
  };

  const clean = sanitizeSentryEvent(event, true);
  const serialized = JSON.stringify(clean);

  // Zero private content, hosts, IPs, local paths, or free-form strings
  assert.doesNotMatch(serialized, /secret|Private|192\.168\.50\.113|jardi|leaked|reading/i);

  // Rich technical diagnostics preserved
  assert.equal(clean.tags.module, 'timeline');
  assert.equal(clean.tags.operation, 'timeline.refresh');
  assert.equal(clean.tags.error_category, 'null_deref');
  assert.equal(clean.tags.http_status, '502');
  assert.equal(clean.tags.unsafe_user_tag, undefined);
  assert.deepEqual(clean.fingerprint, ['timeline.refresh', 'TypeError', 'null_deref']);
  assert.equal(clean.exception.values[0].value, 'timeline.refresh: null_deref');
  assert.equal(clean.exception.values[0].stacktrace.frames[0].filename, 'app:///assets/index-DBa1sT1z.js');
  assert.equal(clean.exception.values[0].stacktrace.frames[1].filename, 'application');
  assert.equal(clean.contexts.diagnostics.platform, 'ios_webkit');
  assert.equal(clean.contexts.diagnostics.pwa_standalone, true);
  assert.equal(clean.contexts.diagnostics.http_status, 502);
  assert.equal(clean.contexts.diagnostics.leaked_title, undefined);
  assert.equal(clean.breadcrumbs.length, 2);
  assert.equal(clean.breadcrumbs[1].message, 'timeline.refresh');
  assert.equal(clean.breadcrumbs[1].data.http_status, 502);
  assert.equal(clean.breadcrumbs[1].data.url, undefined);
});

test('helpers classify safe categories and normalize bundle filenames', () => {
  assert.equal(classifyErrorCategory('QuotaExceededError', 'Storage full'), 'idb_quota');
  assert.equal(classifyErrorCategory('TypeError', 'Failed to fetch'), 'network_error');
  assert.equal(sanitizeFrameFilename('https://my-tunnel.trycloudflare.com/assets/MusicRelease-Ab12.js'), 'app:///assets/MusicRelease-Ab12.js');
  assert.equal(sanitizeFrameFilename('file:///Users/me/app.js'), 'application');
});

test('feedback contains the message and optional email but not the page or other context', () => {
  const clean = sanitizeSentryEvent({
    type: 'feedback', event_id: 'fixture-id',
    request: { url: 'https://example.invalid/private' },
    contexts: { feedback: { message: 'My suggestion', contact_email: 'reply@example.invalid',
      url: 'https://example.invalid/private', replay_id: 'private-replay' } },
    extra: { private: 'private-value' },
  }, false);
  assert.equal(clean.contexts.feedback.message, 'My suggestion');
  assert.equal(clean.contexts.feedback.contact_email, 'reply@example.invalid');
  assert.equal(clean.contexts.feedback.url, undefined);
  assert.equal(clean.contexts.feedback.replay_id, undefined);
  assert.equal(clean.request, undefined);
  assert.equal(clean.extra, undefined);
  assert.equal(clean.user.ip_address, null);
});
