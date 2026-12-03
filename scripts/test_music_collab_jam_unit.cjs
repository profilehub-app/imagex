/**
 * Phase 13 (U9) Unit Tests: IDB v5 collaboration_meta, Safe Mode Jam SSE, Collab/Share/Jam UI & i18n.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ts = require(path.resolve(__dirname, '../frontend-mobile-preview/node_modules/typescript'));

function readRepo(relPath) {
  return fs.readFileSync(path.resolve(__dirname, '..', relPath), 'utf8');
}

// 1. IDB v5 & §0.2 critical removeOfflineTrack guard
const dbSrc = readRepo('frontend-mobile-preview/src/services/musicOfflineDb.ts');
assert(/MUSIC_OFFLINE_DB_VERSION\s*=\s*5\b/.test(dbSrc), 'IDB version must be 5');
assert(dbSrc.includes("collaboration_meta: 'collaboration_meta'"), 'IDB v5 must define collaboration_meta');
const removeIdx = dbSrc.indexOf('export async function removeOfflineTrack');
for (const sym of ['putCollaborationMeta', 'listCollaborationMeta', 'deleteCollaborationMeta']) {
  const pos = dbSrc.indexOf(`export async function ${sym}`);
  assert(pos > 0 && pos < removeIdx, `${sym} MUST be declared ABOVE removeOfflineTrack (§0.2 guard)`);
}

// 2. Collaboration API registers Safe Mode SSE cleanup
const apiSrc = readRepo('frontend-mobile-preview/src/services/musicCollaborationApi.ts');
assert(apiSrc.includes('registerMusicSafetyCleanup'), 'Collab/Jam API must register Safe Mode cleanup');
assert(apiSrc.includes("frame.event === 'jam_ended'"), 'Jam SSE client must handle jam_ended');

// 3. Share Dialog local PNG canvas + Collaborators Dialog QR + Jam Screen contracts
const shareSrc = readRepo('frontend-mobile-preview/src/components/music/hub/parts/MusicShareDialog.tsx');
assert(shareSrc.includes("canvas.toDataURL('image/png')"), 'MusicShareDialog must generate local PNG via canvas');
assert(shareSrc.includes('generateQrMatrix'), 'MusicShareDialog must embed zero-dep QR code');

const collabDlgSrc = readRepo('frontend-mobile-preview/src/components/music/hub/parts/MusicCollaboratorsDialog.tsx');
assert(collabDlgSrc.includes('generateQrMatrix'), 'MusicCollaboratorsDialog must render zero-dep QR SVG');
assert(collabDlgSrc.includes('revokeCollabInviteApi'), 'MusicCollaboratorsDialog must support invite revocation');

const jamSrc = readRepo('frontend-mobile-preview/src/components/music/hub/screens/MusicJamSession.tsx');
assert(jamSrc.includes('subscribeJamEvents') && jamSrc.includes('generateQrMatrix'), 'MusicJamSession must wire SSE & QR');

const shellSrc = readRepo('frontend-mobile-preview/src/components/music/hub/MusicHubShell.tsx');
assert(shellSrc.includes("case 'jam':") && shellSrc.includes('<MusicShareDialog'), 'MusicHubShell must mount Jam & ShareDialog');

// 4. Bilingual i18n parity for Phase 13 namespaces
const i18nSrc = readRepo('frontend-mobile-preview/src/i18n/musicHubTranslations.ts');
const transpiled = ts.transpileModule(i18nSrc, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
});
const i18nMod = { exports: {} };
new Function('exports', 'require', 'module', transpiled.outputText)(i18nMod.exports, require, i18nMod);
for (const ns of ['collab', 'share', 'jam']) {
  assert(i18nMod.exports.musicHubTranslationsPtBR[ns], `pt-BR missing ${ns}`);
  assert(i18nMod.exports.musicHubTranslationsEnUS[ns], `en-US missing ${ns}`);
  assert.deepStrictEqual(
    Object.keys(i18nMod.exports.musicHubTranslationsPtBR[ns]).sort(),
    Object.keys(i18nMod.exports.musicHubTranslationsEnUS[ns]).sort(),
    `i18n mismatch in ${ns}`,
  );
}

console.log('PASS: test_music_collab_jam_unit.cjs (IDB v5, Safe Mode SSE, PNG Share, Collab, Jam & i18n verified)');
