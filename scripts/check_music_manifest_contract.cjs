// Consume bytes from the FastAPI test client, including the DTO serializers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('../frontend-mobile-preview/node_modules/typescript');
const src = fs.readFileSync('frontend-mobile-preview/src/services/musicCatalogApi.ts', 'utf8');
const code = ts.transpileModule(src, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
} }).outputText;
const api = {};
new Function('exports', 'require', code)(api, () => ({
  rememberMusicAccess() {}, isMusicCatalogCacheSafeModeLocked: () => false,
}));
const [kind, provider, result, verification, limit] = JSON.parse(fs.readFileSync(0, 'utf8'));
assert.equal(api.MAX_VERIFICATION_BATCH, limit);
global.fetch = async (url, init) => {
  assert.equal(init.cache, 'no-store');
  assert.match(url, /market=BR/);
  if (init.method === 'POST') {
    assert.deepEqual(JSON.parse(init.body).entry_ids, ['occ2']);
    return Response.json(verification);
  }
  assert.match(url, /manifest=1/);
  return Response.json(result);
};
(async () => {
  const args = [kind, provider, 'group'];
  const { data } = await api.getCollectionManifest(...args, { market: 'BR' });
  assert.deepEqual(data, result.data);
  const updates = await api.verifyCollection(...args, data.manifest, ['occ2'], { market: 'BR' });
  assert.deepEqual(updates, verification.updates);
  const page = data.entries ?? data.tracks;
  if (kind === 'album') assert.equal(page.items[0].disc_number, 2);
  page.items[0].song.can_stream = true;
  assert.throws(() => api.validateManifestPage({ ...result, data }, ...args), /catalog_manifest_invalid/);
  page.items[0].song.can_stream = false;
  data.manifest.filtered_positions = [];
  assert.throws(() => api.validateManifestPage({ ...result, data }, ...args), /catalog_manifest_invalid/);
})().catch(error => { console.error(error); process.exitCode = 1; });
