// Run: node --test scripts/test_community_support_unit.cjs
const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const Module = require('node:module');

const front = path.resolve(__dirname, '../frontend-mobile-preview');
const esbuild = require(path.join(front, 'node_modules/esbuild'));

function compileBundle() {
  const bundle = esbuild.buildSync({
    stdin: {
      resolveDir: front,
      loader: 'tsx',
      contents: `
        import React from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        export * from './src/services/communityConfig';
        export { SupportTriggerButton } from './src/components/common/SupportButton';
        export { SupportDialogContent } from './src/components/common/SupportDialog';
        export { React, renderToStaticMarkup };
      `,
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    logLevel: 'silent',
  });
  const mod = new Module('community-support-fixture');
  mod._compile(bundle.outputFiles[0].text, path.join(front, 'community-support-fixture.cjs'));
  return mod.exports;
}

test('normalizeGithubRepo defaults to profilehub-app/imagex and rejects invalid slugs', () => {
  const { DEFAULT_GITHUB_REPO, normalizeGithubRepo } = compileBundle();
  assert.equal(DEFAULT_GITHUB_REPO, 'profilehub-app/imagex');
  assert.equal(normalizeGithubRepo(undefined), 'profilehub-app/imagex');
  assert.equal(normalizeGithubRepo(''), 'profilehub-app/imagex');
  assert.equal(normalizeGithubRepo('  https://github.com/evil '), 'profilehub-app/imagex');
  assert.equal(normalizeGithubRepo('../evil'), 'profilehub-app/imagex');
  assert.equal(normalizeGithubRepo('owner/..'), 'profilehub-app/imagex');
  assert.equal(normalizeGithubRepo('./.'), 'profilehub-app/imagex');
  assert.equal(normalizeGithubRepo('owner/repo.git'), 'profilehub-app/imagex');
  assert.equal(normalizeGithubRepo('profilehub/imagex-next'), 'profilehub/imagex-next');
  assert.equal(normalizeGithubRepo('ProfileHub/ImageX_2.0'), 'ProfileHub/ImageX_2.0');
});

test('validatePublicHttpsUrl accepts only valid https URLs and rejects unsafe/empty inputs', () => {
  const { validatePublicHttpsUrl } = compileBundle();
  assert.equal(validatePublicHttpsUrl(''), '');
  assert.equal(validatePublicHttpsUrl('   '), '');
  assert.equal(validatePublicHttpsUrl('#'), '');
  assert.equal(validatePublicHttpsUrl('http://ko-fi.com/imagex'), '');
  assert.equal(validatePublicHttpsUrl('javascript:alert(1)'), '');
  assert.equal(validatePublicHttpsUrl('data:text/html,hi'), '');
  assert.equal(validatePublicHttpsUrl('not a url'), '');
  assert.equal(
    validatePublicHttpsUrl('  https://ko-fi.com/imagex  '),
    'https://ko-fi.com/imagex'
  );
  assert.equal(
    validatePublicHttpsUrl('https://discord.gg/abc123XYZ'),
    'https://discord.gg/abc123XYZ'
  );
});

test('getCommunityConfig returns official defaults when unset and respects valid overrides', () => {
  const {
    DEFAULT_COMMUNITY_URL,
    DEFAULT_DONATE_URL,
    DEFAULT_PROMO_SITE_URL,
    getCommunityConfig,
  } = compileBundle();
  const defaultCfg = getCommunityConfig({});
  assert.equal(defaultCfg.githubRepo, 'profilehub-app/imagex');
  assert.equal(defaultCfg.releasesUrl, 'https://github.com/profilehub-app/imagex/releases');
  assert.equal(defaultCfg.promoSiteUrl, 'https://profilehub-app.github.io/imagex/');
  assert.equal(defaultCfg.communityUrl, 'https://discord.gg/mJdcBcpsd2');
  assert.equal(defaultCfg.donateUrl, 'https://ko-fi.com/imagexapp');
  assert.equal(defaultCfg.promoSiteUrl, DEFAULT_PROMO_SITE_URL);
  assert.equal(defaultCfg.communityUrl, DEFAULT_COMMUNITY_URL);
  assert.equal(defaultCfg.donateUrl, DEFAULT_DONATE_URL);
  assert.equal(defaultCfg.donateSecondaryUrl, '');
  assert.equal(defaultCfg.hasConfiguredChannels, true);

  const fallbackOnEmptyAndUnsafe = getCommunityConfig({
    VITE_PROMO_SITE_URL: '',
    VITE_COMMUNITY_URL: 'http://insecure.example/ignore',
    VITE_DONATE_URL: 'javascript:alert(1)',
    VITE_DONATE_SECONDARY_URL: 'http://insecure.example/ignore',
  });
  assert.equal(fallbackOnEmptyAndUnsafe.promoSiteUrl, DEFAULT_PROMO_SITE_URL);
  assert.equal(fallbackOnEmptyAndUnsafe.communityUrl, DEFAULT_COMMUNITY_URL);
  assert.equal(fallbackOnEmptyAndUnsafe.donateUrl, DEFAULT_DONATE_URL);
  assert.equal(fallbackOnEmptyAndUnsafe.donateSecondaryUrl, '');

  const liveCfg = getCommunityConfig({
    VITE_GITHUB_REPO: 'profilehub-app/imagex',
    VITE_PROMO_SITE_URL: 'https://example.org/imagex/',
    VITE_COMMUNITY_URL: 'https://discord.gg/customInvite',
    VITE_DONATE_URL: 'https://ko-fi.com/custom',
    VITE_DONATE_SECONDARY_URL: 'https://github.com/sponsors/profilehub',
  });
  assert.equal(liveCfg.promoSiteUrl, 'https://example.org/imagex/');
  assert.equal(liveCfg.communityUrl, 'https://discord.gg/customInvite');
  assert.equal(liveCfg.donateUrl, 'https://ko-fi.com/custom');
  assert.equal(liveCfg.donateSecondaryUrl, 'https://github.com/sponsors/profilehub');
  assert.equal(liveCfg.hasConfiguredChannels, true);
});

test('SupportTriggerButton renders bilingual labels in full and compact modes', () => {
  const { React, renderToStaticMarkup, SupportTriggerButton } = compileBundle();
  const fullPt = renderToStaticMarkup(
    React.createElement(SupportTriggerButton, { lang: 'pt-BR', compact: false, onClick: () => {} })
  );
  assert.match(fullPt, /Comunidade &amp; Apoio/);

  const compactEn = renderToStaticMarkup(
    React.createElement(SupportTriggerButton, { lang: 'en-US', compact: true, onClick: () => {} })
  );
  assert.match(compactEn, /aria-label="Community &amp; Support"/);
  assert.doesNotMatch(compactEn, />Community &amp; Support</);
});

test('SupportDialogContent handles unconfigured links gracefully without dead hrefs', () => {
  const { React, renderToStaticMarkup, SupportDialogContent } = compileBundle();
  const html = renderToStaticMarkup(
    React.createElement(SupportDialogContent, {
      lang: 'en-US',
      config: {
        githubRepo: 'profilehub-app/imagex',
        releasesUrl: 'https://github.com/profilehub-app/imagex/releases',
        promoSiteUrl: '',
        communityUrl: '',
        donateUrl: '',
        donateSecondaryUrl: '',
        hasConfiguredChannels: false,
      },
      onClose: () => {},
    })
  );
  assert.match(html, /Community &amp; Support/);
  assert.match(html, /https:\/\/github\.com\/profilehub-app\/imagex\/releases/);
  assert.match(html, /appear here once configured/);
  assert.doesNotMatch(html, /href="#"/);
  assert.doesNotMatch(html, /Join Community/);
  assert.doesNotMatch(html, /Support \/ Donate/);
});

test('SupportDialogContent renders default community and donation links safely in both languages', () => {
  const { React, renderToStaticMarkup, SupportDialogContent, getCommunityConfig } = compileBundle();
  const cfg = getCommunityConfig({});
  const htmlEn = renderToStaticMarkup(
    React.createElement(SupportDialogContent, { lang: 'en-US', config: cfg, onClose: () => {} })
  );
  assert.match(htmlEn, /href="https:\/\/discord\.gg\/mJdcBcpsd2"/);
  assert.match(htmlEn, /href="https:\/\/ko-fi\.com\/imagexapp"/);
  assert.match(htmlEn, /href="https:\/\/profilehub-app\.github\.io\/imagex\/"/);
  assert.match(htmlEn, /href="https:\/\/github\.com\/profilehub-app\/imagex\/releases"/);
  assert.doesNotMatch(htmlEn, /appear here once configured/);
  assert.match(htmlEn, /rel="noopener noreferrer"/);

  const htmlPt = renderToStaticMarkup(
    React.createElement(SupportDialogContent, { lang: 'pt-BR', config: cfg, onClose: () => {} })
  );
  assert.match(htmlPt, /Entrar na Comunidade/);
  assert.match(htmlPt, /Apoiar com Doação/);
  assert.match(htmlPt, /Página do Projeto/);

  const customCfg = getCommunityConfig({
    VITE_DONATE_SECONDARY_URL: 'https://github.com/sponsors/profilehub',
  });
  const htmlWithSecondary = renderToStaticMarkup(
    React.createElement(SupportDialogContent, { lang: 'en-US', config: customCfg, onClose: () => {} })
  );
  assert.match(htmlWithSecondary, /href="https:\/\/github\.com\/sponsors\/profilehub"/);
});
