/**
 * Unit test for Stage S6 / A8: standalone App Shell Service Worker registration
 * independent of Web Push notifications.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const mainPath = path.join(rootDir, 'frontend-mobile-preview', 'src', 'main.tsx');
const swHelperPath = path.join(rootDir, 'frontend-mobile-preview', 'src', 'services', 'appShellSw.ts');
const lanScriptPath = path.join(rootDir, 'scripts', 'start_music_lan_https.py');

const mainSrc = fs.readFileSync(mainPath, 'utf8');
assert(mainSrc.includes('registerAppShellServiceWorker'), 'main.tsx must register App Shell SW on boot');
assert(!mainSrc.includes('Notification.requestPermission'), 'App Shell SW registration must NOT depend on Notifications');

const helperSrc = fs.readFileSync(swHelperPath, 'utf8');
assert(helperSrc.includes('window.isSecureContext'), 'appShellSw.ts must guard registration on window.isSecureContext');
assert(helperSrc.includes("navigator.serviceWorker.register('/sw.js', { scope: '/' })"), 'appShellSw.ts must register /sw.js at root scope');
assert(!helperSrc.includes('Notification'), 'appShellSw.ts must stay completely independent of Notifications/Push');

assert(fs.existsSync(lanScriptPath), 'scripts/start_music_lan_https.py must exist');

console.log('PASS: test_music_sw_registration_unit.cjs (standalone App Shell SW boot & HTTPS guard verified)');
