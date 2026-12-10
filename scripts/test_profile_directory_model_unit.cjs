/**
 * Pure Node unit tests for Profile Directory Model & ProfileDirectoryPanel contracts.
 * Executable with `node scripts/test_profile_directory_model_unit.cjs` without installing dependencies.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const MODEL_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'services', 'profileDirectoryModel.ts');
const PANEL_PATH = path.join(ROOT, 'frontend-mobile-preview', 'src', 'components', 'profile-hub', 'ProfileDirectoryPanel.tsx');

function stripTypesForProfileDirectoryModel(source) {
  const exportedNames = [];
  let code = source
    // Remove type-only imports
    .replace(/^\s*import\s+type\s+[\s\S]*?;\s*$/gm, '')
    // Record & strip `export const` / `export function`
    .replace(/\bexport\s+const\s+([A-Za-z_$][\w$]*)/g, (_, name) => {
      exportedNames.push(name);
      return `const ${name}`;
    })
    .replace(/\bexport\s+function\s+([A-Za-z_$][\w$]*)/g, (_, name) => {
      exportedNames.push(name);
      return `function ${name}`;
    })
    // Strip function signatures & return types used in profileDirectoryModel.ts
    .replace(/\(value:\s*string\)/g, '(value)')
    .replace(/\(key:\s*string,\s*page:\s*DirectoryPage\):\s*boolean/g, '(key, page)')
    .replace(/\(page:\s*DirectoryPage\):\s*\[string,\s*string\]\[\]/g, '(page)')
    .replace(/\(name\?:\s*string\s*\|\s*null,\s*sourceUrl\?:\s*string\s*\|\s*null\):\s*boolean/g, '(name, sourceUrl)')
    .replace(/\(session:\s*DirectorySession,\s*language:\s*string,\s*localLetter\?:\s*string\s*\|\s*null,\s*genderOverride\?:\s*string\s*\|\s*null\)/g, '(session, language, localLetter, genderOverride)')
    .replace(/\(page:\s*DirectoryPage,\s*values:\s*Record<string,\s*string\[\]>,\s*categoryUrl\?:\s*string\)/g, '(page, values, categoryUrl)')
    // Strip local variable type annotations & `as` casts & non-null assertions
    .replace(/let\s+activeGender:\s*string\s*\|\s*null\s*=/g, 'let activeGender =')
    .replace(/\s+as\s+'rank'\s*\|\s*'video_count'\s*\|\s*'photo_count'/g, '')
    .replace(/([ab]\[field\])!/g, '$1');

  code += `\nmodule.exports = { ${exportedNames.join(', ')} };\n`;
  return code;
}

function loadProfileDirectoryModel() {
  const src = fs.readFileSync(MODEL_PATH, 'utf8');
  let jsCode = null;
  try {
    const ts = require(path.join(ROOT, 'frontend-mobile-preview', 'node_modules', 'typescript'));
    jsCode = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
      },
    }).outputText;
  } catch {
    jsCode = stripTypesForProfileDirectoryModel(src);
  }
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', jsCode);
  fn(mod.exports, require, mod);
  return mod.exports;
}

const model = loadProfileDirectoryModel();

function makePortalStatePage(overrides = {}) {
  return {
    contract_version: 1,
    adapter_id: 'portal_state_directory',
    directory_key: 'portal.example:pornstars',
    query_key: 'portal.example:pornstars:all',
    source_url: 'https://portal.example/pornstars/all',
    page_url: 'https://portal.example/pornstars/all/countries/br?gender=female',
    items: [],
    loaded_count: 0,
    page_complete: true,
    directory_complete: false,
    warnings: [],
    pagination: {
      current_page: 1,
      links: [{ url: 'https://portal.example/pornstars/all?page=2', page: 2 }],
      previous_url: null,
      next_url: 'https://portal.example/pornstars/all?page=2',
      has_more: true,
      reported_total: 5,
    },
    capabilities: {
      all_url: 'https://portal.example/pornstars/all',
      query_url: 'https://portal.example/pornstars/all/countries/br',
      active_letter: null,
      active_category: 'country_br',
      alphabet_links: {},
      category_links: {
        country_br: 'https://portal.example/pornstars/all/countries/br',
        country_us: 'https://portal.example/pornstars/all/countries/us',
        format_4k: 'https://portal.example/pornstars/all/4k',
        format_vr: 'https://portal.example/pornstars/all/vr',
        pornstars: 'https://portal.example/pornstars/all',
        top_br: 'https://portal.example/pornstars/all/top-br',
        creators: 'https://portal.example/pornstars/all/creators',
        celebrities: 'https://portal.example/pornstars/all/celebrities',
        female: 'https://portal.example/pornstars/female',
        male: 'https://portal.example/pornstars/male',
        'categories/hd': 'https://portal.example/pornstars/categories/hd',
      },
      remote_filters: [
        {
          name: 'country',
          kind: 'choice',
          multiple: false,
          choices: [
            { value: 'br', label: 'Brazil' },
            { value: 'us', label: 'United States' },
          ],
          minimum: null,
          maximum: null,
        },
        {
          name: 'format',
          kind: 'choice',
          multiple: false,
          choices: [
            { value: '4k', label: '4K' },
            { value: 'vr', label: 'VR' },
          ],
          minimum: null,
          maximum: null,
        },
        {
          name: 'section',
          kind: 'choice',
          multiple: false,
          choices: [
            { value: 'pornstars', label: 'Pornstars' },
            { value: 'top_br', label: 'Top BR' },
            { value: 'creators', label: 'Creators' },
            { value: 'celebrities', label: 'Celebrities' },
          ],
          minimum: null,
          maximum: null,
        },
        {
          name: 'gender',
          kind: 'choice',
          multiple: false,
          choices: [
            { value: 'female', label: 'Female' },
            { value: 'male', label: 'Male' },
          ],
          minimum: null,
          maximum: null,
        },
      ],
      name_search_scope: 'loaded_profiles',
      source_order: 'rank',
      local_sort_fields: ['rank', 'video_count'],
    },
    ...overrides,
  };
}

test('directoryFilterUrl resolves country, format, section, gender combinations and clears back to all_url', () => {
  const page = makePortalStatePage();

  assert.equal(
    model.directoryFilterUrl(page, { country: ['br'] }),
    'https://portal.example/pornstars/all/countries/br',
  );
  assert.equal(
    model.directoryFilterUrl(page, { format: ['4k'] }),
    'https://portal.example/pornstars/all/4k',
  );
  assert.equal(
    model.directoryFilterUrl(page, { section: ['creators'] }),
    'https://portal.example/pornstars/all/creators',
  );
  assert.equal(
    model.directoryFilterUrl(page, { section: ['pornstars'] }),
    'https://portal.example/pornstars/all',
  );
  assert.equal(
    model.directoryFilterUrl(page, { country: ['br'], gender: ['female'] }),
    'https://portal.example/pornstars/all/countries/br?gender=female',
  );
  assert.equal(
    model.directoryFilterUrl(page, { section: ['creators'], gender: ['female'] }),
    'https://portal.example/pornstars/all/creators?gender=female',
  );

  // Clearing country/format/section/gender must return all_url instead of staying stuck on /countries/br
  assert.equal(
    model.directoryFilterUrl(page, { country: [], format: [], section: [], gender: [] }),
    'https://portal.example/pornstars/all',
  );

  // Explicit categoryUrl on route-filter page applies only non-route filters (gender) without ?country/&format/&section
  assert.equal(
    model.directoryFilterUrl(
      page,
      { country: ['br'], format: ['4k'], section: ['creators'], gender: ['female'] },
      'https://portal.example/pornstars/categories/hd',
    ),
    'https://portal.example/pornstars/categories/hd?gender=female',
  );
});

test('visibleDirectoryCategoryLinks hides country_*, format_* and section keys while preserving genuine categories', () => {
  const page = makePortalStatePage();

  assert.equal(model.isRouteFilterCategoryKey('country_br', page), true);
  assert.equal(model.isRouteFilterCategoryKey('format_4k', page), true);
  assert.equal(model.isRouteFilterCategoryKey('pornstars', page), true);
  assert.equal(model.isRouteFilterCategoryKey('top_br', page), true);
  assert.equal(model.isRouteFilterCategoryKey('creators', page), true);
  assert.equal(model.isRouteFilterCategoryKey('celebrities', page), true);

  assert.equal(model.isRouteFilterCategoryKey('female', page), false);
  assert.equal(model.isRouteFilterCategoryKey('male', page), false);
  assert.equal(model.isRouteFilterCategoryKey('categories/hd', page), false);

  const visible = model.visibleDirectoryCategoryLinks(page);
  assert.deepEqual(
    visible.map(([key]) => key),
    ['female', 'male', 'categories/hd'],
  );
});

test('projectDirectory finds last-page profile in loaded session profiles and preserves remote pagination when not searching', () => {
  const page1Url = 'https://portal.example/pornstars/all?page=1';
  const page5Url = 'https://portal.example/pornstars/all?page=5';

  const p1 = {
    key: 'alice-first',
    source_url: 'https://portal.example/profile/alice-first',
    name: 'Alice FirstPage',
    image_url: null,
    description: null,
    rank: 1,
    video_count: 10,
    photo_count: 20,
    album_count: 2,
    provenance_page_url: page1Url,
    gender: 'female',
  };
  const p5 = {
    key: 'zara-last',
    source_url: 'https://portal.example/profile/zara-last',
    name: 'Zara LastPage',
    image_url: null,
    description: null,
    rank: 250,
    video_count: 5,
    photo_count: 12,
    album_count: 1,
    provenance_page_url: page5Url,
    gender: 'female',
  };

  const baseSession = {
    sourceUrl: 'https://portal.example/pornstars/all',
    pages: {
      [page1Url]: makePortalStatePage({
        page_url: page1Url,
        items: [p1],
        pagination: {
          current_page: 1,
          links: [{ url: page5Url, page: 5 }],
          previous_url: null,
          next_url: 'https://portal.example/pornstars/all?page=2',
          has_more: true,
          reported_total: 5,
        },
      }),
      [page5Url]: makePortalStatePage({
        page_url: page5Url,
        items: [p5],
        pagination: {
          current_page: 5,
          links: [{ url: page1Url, page: 1 }],
          previous_url: 'https://portal.example/pornstars/all?page=4',
          next_url: null,
          has_more: false,
          reported_total: 5,
        },
      }),
    },
    profiles: {
      [p1.key]: p1,
      [p5.key]: p5,
    },
    pageUrl: page1Url,
    search: '',
    sort: 'source',
    view: 'grid',
    displayPage: 1,
    focusedProfileKey: null,
    appendMode: false,
  };

  // Without local search/sort/letter: preserves remote pagination (only page 1 items, local: false)
  const remoteView = model.projectDirectory(baseSession, 'en-US');
  assert.equal(remoteView.local, false);
  assert.equal(remoteView.loaded, 2);
  assert.deepEqual(remoteView.items.map(item => item.name), ['Alice FirstPage']);

  // With local search: searches across all loaded session profiles and finds Zara LastPage from page 5
  const searchView = model.projectDirectory({ ...baseSession, search: 'Zara LastPage' }, 'en-US');
  assert.equal(searchView.local, true);
  assert.equal(searchView.loaded, 2);
  assert.deepEqual(searchView.items.map(item => item.name), ['Zara LastPage']);
});

test('DynamicVideoPortalDirectoryAdapter-style page with query_url does not throw directory_filters_unavailable', () => {
  const dynamicPage = {
    contract_version: 1,
    adapter_id: 'dynamic_video_portal_directory',
    directory_key: 'video-portal.example:models',
    query_key: 'video-portal.example:models:default',
    source_url: 'https://video-portal.example/models',
    page_url: 'https://video-portal.example/models?page=2',
    items: [],
    loaded_count: 0,
    page_complete: true,
    directory_complete: false,
    warnings: [],
    pagination: {
      current_page: 2,
      links: [{ url: 'https://video-portal.example/models?page=1', page: 1 }],
      previous_url: 'https://video-portal.example/models?page=1',
      next_url: 'https://video-portal.example/models?page=3',
      has_more: true,
      reported_total: 10,
    },
    capabilities: {
      all_url: 'https://video-portal.example/models',
      query_url: 'https://video-portal.example/models',
      active_letter: null,
      active_category: null,
      alphabet_links: {},
      category_links: {},
      remote_filters: [
        {
          name: 'gender',
          kind: 'choice',
          multiple: false,
          choices: [
            { value: 'female', label: 'Female' },
            { value: 'male', label: 'Male' },
          ],
          minimum: null,
          maximum: null,
        },
      ],
      name_search_scope: 'loaded_profiles',
      source_order: 'source',
      local_sort_fields: ['video_count'],
    },
  };

  assert.doesNotThrow(() => model.directoryFilterUrl(dynamicPage, { gender: ['female'] }));
  assert.equal(
    model.directoryFilterUrl(dynamicPage, { gender: ['female'] }),
    'https://video-portal.example/models?gender=female',
  );
  assert.equal(
    model.directoryFilterUrl(dynamicPage, { gender: [] }),
    'https://video-portal.example/models',
  );
});

test('ProfileDirectoryPanel static contract uses visibleDirectoryCategoryLinks and hydrates active_category route filters', () => {
  const panelSrc = fs.readFileSync(PANEL_PATH, 'utf8');

  assert.match(panelSrc, /import\s*\{[^}]*\bvisibleDirectoryCategoryLinks\b[^}]*\}\s*from\s*'\.\.\/\.\.\/services\/profileDirectoryModel'/);
  assert.ok(panelSrc.includes('visibleDirectoryCategoryLinks(page)'), 'ProfileDirectoryPanel must call visibleDirectoryCategoryLinks(page)');
  assert.ok(!panelSrc.includes('Object.entries(page.capabilities.category_links)'), 'ProfileDirectoryPanel must not render raw category_links entries');
  assert.ok(!panelSrc.includes('Object.keys(page.capabilities.category_links)'), 'ProfileDirectoryPanel must gate category select on visibleDirectoryCategoryLinks');

  // Hydration of active_category into draft for country_, format_, and section
  assert.ok(panelSrc.includes("activeCategory.startsWith('country_')"), 'ProfileDirectoryPanel must hydrate country_ active_category into draft');
  assert.ok(panelSrc.includes("activeCategory.startsWith('format_')"), 'ProfileDirectoryPanel must hydrate format_ active_category into draft');
  assert.ok(panelSrc.includes("field.name === 'section'"), 'ProfileDirectoryPanel must hydrate section active_category into draft');
  assert.ok(panelSrc.includes('activeCategoryRouteField'), 'ProfileDirectoryPanel must avoid double counting active_category route filters in activeFilters');
  assert.ok(
    panelSrc.includes("country: [], format: [], section: [], [field.name]: selectedValues"),
    'ProfileDirectoryPanel must clear mutually-exclusive route filters when switching country/format/section',
  );
});

test('directoryFilterUrl preserves genuine non-route active_category when changing gender and validates gender choices', () => {
  const catPage = makePortalStatePage({
    page_url: 'https://portal.example/pornstars/all/categories/hd',
    capabilities: {
      ...makePortalStatePage().capabilities,
      query_url: 'https://portal.example/pornstars/all/categories/hd',
      active_category: 'categories/hd',
    },
  });

  // Changing gender on a genuine category must keep query_url instead of falling back to all_url
  assert.equal(
    model.directoryFilterUrl(catPage, { country: [], format: [], section: [], gender: ['female'] }),
    'https://portal.example/pornstars/all/categories/hd?gender=female',
  );
  assert.equal(
    model.directoryFilterUrl(catPage, { country: [], format: [], section: [], gender: [] }),
    'https://portal.example/pornstars/all/categories/hd',
  );

  // Invalid gender choice on route-filter branch throws invalid_directory_filter
  assert.throws(
    () => model.directoryFilterUrl(catPage, { country: ['br'], gender: ['invalid_choice'] }),
    /invalid_directory_filter/,
  );
});

test('directoryFilterUrl preserves A-Z letter and orientation query_url on gender changes, while still clearing active route filters to all_url', () => {
  const baseCaps = makePortalStatePage().capabilities;

  const letterPage = makePortalStatePage({
    source_url: 'https://portal-state.example/pornstars',
    page_url: 'https://portal-state.example/pornstars/all/a',
    capabilities: {
      ...baseCaps,
      all_url: 'https://portal-state.example/pornstars',
      query_url: 'https://portal-state.example/pornstars/all/a',
      active_letter: 'A',
      active_category: null,
    },
  });

  // Changing and clearing gender on an A-Z page must preserve /pornstars/all/a instead of falling back to all_url
  assert.equal(
    model.directoryFilterUrl(letterPage, { country: [], format: [], section: [], gender: ['female'] }),
    'https://portal-state.example/pornstars/all/a?gender=female',
  );
  assert.equal(
    model.directoryFilterUrl(letterPage, { country: [], format: [], section: [], gender: [] }),
    'https://portal-state.example/pornstars/all/a',
  );

  const orientationPage = makePortalStatePage({
    source_url: 'https://portal-state.example/pornstars',
    page_url: 'https://portal-state.example/gay/pornstars',
    capabilities: {
      ...baseCaps,
      all_url: 'https://portal-state.example/pornstars',
      query_url: 'https://portal-state.example/gay/pornstars',
      active_letter: null,
      active_category: null,
    },
  });

  // Changing and clearing gender on an orientation/subsection page must preserve /gay/pornstars instead of falling back to all_url
  assert.equal(
    model.directoryFilterUrl(orientationPage, { country: [], format: [], section: [], gender: ['male'] }),
    'https://portal-state.example/gay/pornstars?gender=male',
  );
  assert.equal(
    model.directoryFilterUrl(orientationPage, { country: [], format: [], section: [], gender: [] }),
    'https://portal-state.example/gay/pornstars',
  );

  // Clearing an active route filter (country_br) must still fall back to all_url
  const activeRouteFilterPage = makePortalStatePage({
    source_url: 'https://portal-state.example/pornstars',
    page_url: 'https://portal-state.example/pornstars/all/countries/br?gender=female',
    capabilities: {
      ...baseCaps,
      all_url: 'https://portal-state.example/pornstars',
      query_url: 'https://portal-state.example/pornstars/all/countries/br',
      active_letter: null,
      active_category: 'country_br',
    },
  });
  assert.equal(
    model.directoryFilterUrl(activeRouteFilterPage, { country: [], format: [], section: [], gender: [] }),
    'https://portal-state.example/pornstars',
  );
});
