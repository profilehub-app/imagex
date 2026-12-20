/**
 * Unit tests for global local-first Music Hub region & sub-region detection
 * (`musicMarket.ts` + `musicRegionProfile.ts`).
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('../frontend-mobile-preview/node_modules/typescript');

const ROOT = path.resolve(__dirname, '..');

function loadTsModule(relPath, cache = new Map()) {
  const fullPath = path.resolve(ROOT, relPath);
  if (cache.has(fullPath)) return cache.get(fullPath).exports;
  const source = fs.readFileSync(fullPath, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: fullPath,
  });
  const mod = { exports: {} };
  cache.set(fullPath, mod);
  const localRequire = (spec) => {
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const candidate = path.resolve(path.dirname(fullPath), spec.endsWith('.ts') ? spec : `${spec}.ts`);
      return loadTsModule(path.relative(ROOT, candidate), cache);
    }
    return require(spec);
  };
  new Function('require', 'module', 'exports', transpiled.outputText)(localRequire, mod, mod.exports);
  return mod.exports;
}

const marketMod = loadTsModule('frontend-mobile-preview/src/services/musicMarket.ts');
const regionMod = loadTsModule('frontend-mobile-preview/src/services/musicRegionProfile.ts');

const {
  SUPPORTED_MUSIC_MARKETS,
  detectDefaultMusicMarket,
  detectDefaultMusicMarketDetailed,
  resolveEffectiveMusicMarket,
  formatMusicMarketLabel,
  listSortedMusicMarkets,
} = marketMod;

const {
  resolveRegionFromCoordinates,
  resolveMusicRegionProfile,
  buildRegionCacheKey,
  listSubRegionsForMarket,
} = regionMod;

// 1. Timezone takes priority over browser language region subtag
assert.equal(
  detectDefaultMusicMarket({ languages: ['en-US'], timeZone: 'America/Sao_Paulo', appLocale: 'en-US' }),
  'BR',
);
assert.equal(
  detectDefaultMusicMarket({ languages: ['en-US'], timeZone: 'Asia/Tokyo', appLocale: 'en-US' }),
  'JP',
);
assert.equal(
  detectDefaultMusicMarket({ languages: ['pt-BR'], timeZone: 'Europe/Lisbon', appLocale: 'pt-BR' }),
  'PT',
);
assert.equal(
  detectDefaultMusicMarket({ languages: ['en-GB'], timeZone: 'America/Bogota', appLocale: 'en-US' }),
  'CO',
);
assert.equal(
  detectDefaultMusicMarket({ languages: ['en-GB'], timeZone: 'Africa/Lagos', appLocale: 'en-US' }),
  'NG',
);
assert.equal(
  detectDefaultMusicMarket({ languages: ['en-US'], timeZone: 'Asia/Kolkata', appLocale: 'en-US' }),
  'IN',
);
assert.equal(
  detectDefaultMusicMarket({ languages: ['en-US'], timeZone: 'Australia/Sydney', appLocale: 'en-US' }),
  'AU',
);

// 2. Unmapped non-neutral timezone falls back to Global ('ZZ'), never falsely forcing US/BR
const unmapped = detectDefaultMusicMarketDetailed({
  languages: ['en'],
  timeZone: 'Atlantic/Reykjavik',
  appLocale: 'en-US',
});
assert.equal(unmapped.market, 'ZZ');
assert.equal(unmapped.source, 'global_fallback');

// 3. Neutral UTC falls through to browser language region subtag, then appLocale
const utcWithLang = detectDefaultMusicMarketDetailed({
  languages: ['es-MX'],
  timeZone: 'UTC',
  appLocale: 'en-US',
});
assert.equal(utcWithLang.market, 'MX');
assert.equal(utcWithLang.source, 'language');

const utcAppFallback = detectDefaultMusicMarketDetailed({
  languages: ['en'],
  timeZone: 'Etc/UTC',
  appLocale: 'en-US',
});
assert.equal(utcAppFallback.market, 'US');
assert.equal(utcAppFallback.source, 'app_locale');

// 4. Priority order: manual > local_geo > timezone > language
const geoHint = { market: 'BR', subRegionId: 'BR-NE', detectedAt: 1700000000000 };
assert.equal(
  resolveEffectiveMusicMarket('auto', 'US', {
    languages: ['en-US'],
    timeZone: 'America/Sao_Paulo',
    localGeoHint: geoHint,
  }),
  'BR',
);
assert.equal(
  resolveEffectiveMusicMarket('manual', 'JP', {
    languages: ['pt-BR'],
    timeZone: 'America/Sao_Paulo',
    localGeoHint: geoHint,
  }),
  'JP',
);

// 5. Sub-region detection & honest confidence
const neProfile = resolveMusicRegionProfile({
  locale: 'pt-BR',
  marketMode: 'auto',
  subRegionMode: 'auto',
  env: { languages: ['pt-BR'], timeZone: 'America/Fortaleza' },
});
assert.equal(neProfile.market, 'BR');
assert.equal(neProfile.subRegionId, 'BR-NE');
assert.equal(neProfile.subRegionSource, 'timezone');
assert.equal(neProfile.subRegionConfidence, 'medium');
assert.equal(neProfile.tasteRegionLocked, false);

const spProfile = resolveMusicRegionProfile({
  locale: 'pt-BR',
  marketMode: 'auto',
  subRegionMode: 'auto',
  env: { languages: ['en-US'], timeZone: 'America/Sao_Paulo' },
});
assert.equal(spProfile.market, 'BR');
assert.equal(spProfile.subRegionId, 'BR-SE');
assert.equal(spProfile.subRegionConfidence, 'low');

const jpProfile = resolveMusicRegionProfile({
  locale: 'en-US',
  marketMode: 'auto',
  subRegionMode: 'auto',
  env: { languages: ['en-US'], timeZone: 'Asia/Tokyo' },
});
assert.equal(jpProfile.market, 'JP');
assert.equal(jpProfile.subRegionId, null);
assert.equal(jpProfile.subRegionSource, 'unavailable');
assert.equal(jpProfile.hasDistinctSubRegions, true);

const offSubProfile = resolveMusicRegionProfile({
  locale: 'pt-BR',
  marketMode: 'auto',
  subRegionMode: 'off',
  env: { languages: ['pt-BR'], timeZone: 'America/Fortaleza' },
});
assert.equal(offSubProfile.subRegionId, null);
assert.equal(offSubProfile.subRegionSource, 'off');

const geoOverrideProfile = resolveMusicRegionProfile({
  locale: 'pt-BR',
  marketMode: 'auto',
  subRegionMode: 'auto',
  localGeoHint: geoHint,
  env: { languages: ['en-US'], timeZone: 'America/Sao_Paulo' },
});
assert.equal(geoOverrideProfile.market, 'BR');
assert.equal(geoOverrideProfile.marketSource, 'local_geo');
assert.equal(geoOverrideProfile.subRegionId, 'BR-NE');
assert.equal(geoOverrideProfile.subRegionSource, 'local_geo');
assert.equal(geoOverrideProfile.subRegionConfidence, 'high');

// Manual market change ignores stale localGeoHint sub-region from another country
const switchedManual = resolveMusicRegionProfile({
  locale: 'en-US',
  marketMode: 'manual',
  savedMarket: 'DE',
  subRegionMode: 'manual',
  savedSubRegionId: 'BR-NE',
  localGeoHint: geoHint,
});
assert.equal(switchedManual.market, 'DE');
assert.equal(switchedManual.subRegionId, null);

assert.equal(buildRegionCacheKey('pt-BR', neProfile), 'pt-BR|BR|BR-NE');

// 6. Local-only coordinate coarsening: accurate across continents, never exposes lat/lon
const cityChecks = [
  ['Fortaleza', -3.73, -38.52, 'BR', 'BR-NE'],
  ['Recife', -8.05, -34.88, 'BR', 'BR-NE'],
  ['Salvador', -12.97, -38.50, 'BR', 'BR-NE'],
  ['Manaus', -3.11, -60.02, 'BR', 'BR-N'],
  ['Belem', -1.45, -48.50, 'BR', 'BR-N'],
  ['Brasilia', -15.79, -47.88, 'BR', 'BR-CO'],
  ['Cuiaba', -15.60, -56.09, 'BR', 'BR-CO'],
  ['Sao Paulo', -23.55, -46.63, 'BR', 'BR-SE'],
  ['Rio de Janeiro', -22.90, -43.17, 'BR', 'BR-SE'],
  ['Belo Horizonte', -19.92, -43.94, 'BR', 'BR-SE'],
  ['Curitiba', -25.43, -49.27, 'BR', 'BR-S'],
  ['Porto Alegre', -30.03, -51.22, 'BR', 'BR-S'],
  ['New York', 40.71, -74.01, 'US', 'US-NE'],
  ['Houston', 29.76, -95.37, 'US', 'US-S'],
  ['Los Angeles', 34.05, -118.24, 'US', 'US-W'],
  ['Lisbon', 38.72, -9.14, 'PT', 'PT-C'],
  ['Porto', 41.15, -8.62, 'PT', 'PT-N'],
  ['Faro', 37.02, -7.93, 'PT', 'PT-S'],
  ['London', 51.50, -0.12, 'GB', 'GB-ENG'],
  ['Brussels', 50.85, 4.35, 'BE', null],
  ['Amsterdam', 52.37, 4.90, 'NL', null],
  ['Paris', 48.85, 2.35, 'FR', 'FR-N'],
  ['Berlin', 52.52, 13.40, 'DE', 'DE-E'],
  ['Mexico City', 19.43, -99.13, 'MX', 'MX-C'],
  ['Bogota', 4.71, -74.07, 'CO', 'CO-C'],
  ['Buenos Aires', -34.60, -58.38, 'AR', 'AR-BA'],
  ['Tokyo', 35.68, 139.69, 'JP', 'JP-KT'],
  ['Osaka', 34.69, 135.50, 'JP', 'JP-KS'],
  ['Seoul', 37.56, 126.97, 'KR', null],
  ['Mumbai', 19.07, 72.87, 'IN', 'IN-W'],
  ['Sydney', -33.86, 151.21, 'AU', 'AU-E'],
  ['Lagos', 6.52, 3.38, 'NG', null],
  ['Johannesburg', -26.20, 28.04, 'ZA', null],
  ['Cairo', 30.04, 31.24, 'EG', null],
];

for (const [city, lat, lon, expectedMarket, expectedSub] of cityChecks) {
  const hint = resolveRegionFromCoordinates(lat, lon, 123456);
  assert.ok(hint, `${city} should resolve`);
  assert.equal(hint.market, expectedMarket, `${city} market mismatch`);
  assert.equal(hint.subRegionId, expectedSub, `${city} subRegionId mismatch`);
  assert.deepEqual(Object.keys(hint).sort(), ['detectedAt', 'market', 'subRegionId'], `${city} must never persist coordinates`);
}

assert.equal(resolveRegionFromCoordinates(999, 0), null);
assert.equal(resolveRegionFromCoordinates(NaN, -46), null);

// 7. Localized market listing covers every continent with ZZ Global pinned first
assert.ok(SUPPORTED_MUSIC_MARKETS.length >= 50, 'Should support 50+ global markets');
const ptMarkets = listSortedMusicMarkets('pt-BR');
assert.equal(ptMarkets[0], 'ZZ');
assert.ok(ptMarkets.includes('NG') && ptMarkets.includes('IN') && ptMarkets.includes('CO') && ptMarkets.includes('JP'));
assert.ok(formatMusicMarketLabel('JP', 'pt-BR').length > 2);
assert.ok(formatMusicMarketLabel('ZZ', 'en-US') === 'Global');
assert.ok(listSubRegionsForMarket('BR').length === 5);

console.log(`PASS test_music_region_profile_unit (${cityChecks.length} cities + ${SUPPORTED_MUSIC_MARKETS.length} markets verified)`);
