import assert from 'node:assert/strict';
import { detectPushSupport, urlBase64ToUint8Array } from '../src/services/webPushClient.ts';

// 1. Secure desktop/Android browser -> supported
{
  const cap = detectPushSupport({
    isSecureContext: true,
    hasServiceWorker: true,
    hasPushManager: true,
    hasNotification: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/130.0',
    isStandalone: false,
  });
  assert.equal(cap.supported, true);
  assert.equal(cap.reason, 'supported');
}

// 2. Plain HTTP local Wi-Fi -> insecure_http
{
  const cap = detectPushSupport({
    isSecureContext: false,
    hasServiceWorker: true,
    hasPushManager: true,
    hasNotification: true,
    userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/130.0',
    isStandalone: false,
  });
  assert.equal(cap.supported, false);
  assert.equal(cap.reason, 'insecure_http');
}

// 3. iOS Safari outside Home Screen -> ios_needs_homescreen
{
  const cap = detectPushSupport({
    isSecureContext: true,
    hasServiceWorker: true,
    hasPushManager: false,
    hasNotification: false,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1',
    isStandalone: false,
  });
  assert.equal(cap.supported, false);
  assert.equal(cap.reason, 'ios_needs_homescreen');
}

// 4. Embedded pywebview without PushManager -> unsupported_webview
{
  const cap = detectPushSupport({
    isSecureContext: true,
    hasServiceWorker: false,
    hasPushManager: false,
    hasNotification: true,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/130.0',
    isStandalone: false,
  });
  assert.equal(cap.supported, false);
  assert.equal(cap.reason, 'unsupported_webview');
}

// 5. iOS Home Screen standalone with PushManager -> supported
{
  const cap = detectPushSupport({
    isSecureContext: true,
    hasServiceWorker: true,
    hasPushManager: true,
    hasNotification: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
    isStandalone: true,
  });
  assert.equal(cap.supported, true);
  assert.equal(cap.reason, 'supported');
  assert.equal(cap.deviceLabel, 'iOS PWA');
}

// 6. Base64URL conversion
{
  const bytes = urlBase64ToUint8Array('AQID');
  assert.deepEqual(Array.from(bytes), [1, 2, 3]);
}
console.log('notifications-client tests passed');
