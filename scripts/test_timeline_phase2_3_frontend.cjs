const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const Module = require('node:module');

const front = path.resolve(__dirname, '../frontend-mobile-preview');
const esbuild = require(path.join(front, 'node_modules/esbuild'));

const bundle = esbuild.buildSync({
  stdin: {
    resolveDir: front,
    loader: 'tsx',
    contents: `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { TimelinePostCard } from './src/components/profile-hub/timeline/TimelinePostCard';
      import { TimelineSearchResults } from './src/components/profile-hub/timeline/TimelineSearchResults';
      import { useAppStore } from './src/store/useAppStore';
      import { translations } from './src/i18n/translations';

      const noop = () => {};

      export function getTimelineSearchDicts() {
        return {
          pt: translations['pt-BR'].timelineSearch,
          en: translations['en-US'].timelineSearch,
        };
      }

      export function renderSourceOnlyCard() {
        const post = {
          id: 'p2-source-only',
          creatorId: 'streamhub:source',
          creatorName: 'StreamHub',
          creatorHandle: '',
          creatorAvatar: '',
          creatorAttribution: 'source_only',
          type: 'video',
          source: 'streamhub',
          originalUrl: 'https://streamhub.example/watch/v101',
          thumbnail: 'https://cdn.streamhub.example/thumb-never-avatar.jpg',
          title: 'Sunset Color Grading',
          duration: '12:14',
          comments: [],
          likes: null,
          date: '2026-06-01',
        };
        return renderToStaticMarkup(
          <TimelinePostCard
            post={post}
            sourceLabel="StreamHub"
            onOpenComments={noop}
            onOpenLightbox={noop}
            suspended
          />
        );
      }

      export function renderVerifiedCard() {
        const post = {
          id: 'p2-verified',
          creatorId: 'https://streamhub.example/profile/clara-motion',
          creatorName: 'Clara Motion',
          creatorHandle: '@claramotion',
          creatorAvatar: 'https://cdn.streamhub.example/av-clara.jpg',
          creatorAttribution: 'verified',
          type: 'video',
          source: 'streamhub',
          originalUrl: 'https://streamhub.example/watch/v102',
          thumbnail: 'https://cdn.streamhub.example/t102.jpg',
          title: 'Analog Synth Session',
          duration: '6:43',
          comments: [],
          likes: 42,
          date: '2026-06-02',
        };
        return renderToStaticMarkup(
          <TimelinePostCard
            post={post}
            sourceLabel="StreamHub"
            onOpenProfile={noop}
            onOpenComments={noop}
            onOpenLightbox={noop}
            suspended
          />
        );
      }

      export function renderPhase3Search(lang) {
        const prev = useAppStore.getState();
        useAppStore.setState({
          ...prev,
          settings: { ...prev.settings, language: lang },
        });
        const v1 = {
          id: 'sh:v1',
          creatorId: 'https://streamhub.example/profile/clara-motion',
          creatorName: 'Clara Motion',
          creatorHandle: '@claramotion',
          creatorAvatar: 'https://cdn.streamhub.example/av-clara.jpg',
          creatorAttribution: 'verified',
          type: 'video',
          source: 'streamhub',
          originalUrl: 'https://streamhub.example/watch/v1',
          thumbnail: 'https://cdn.streamhub.example/v1.jpg',
          title: 'Analog Synth Session 1',
          comments: [],
          likes: null,
          date: '2026-06-01',
        };
        const v2 = { ...v1, id: 'sh:v2', title: 'Analog Synth Session 2', originalUrl: 'https://streamhub.example/watch/v2' };
        return renderToStaticMarkup(
          <TimelineSearchResults
            query="analog synth"
            activeSource="all"
            activeCategory="all"
            xPostsMode="top"
            availableSources={[
              { id: 'streamhub', name: 'StreamHub', categories: ['videos'], supportsLiveConnector: true },
              { id: 'streamhub_dup', name: 'StreamHub', categories: ['videos'], supportsLiveConnector: true },
              { id: 'catalog_a', name: 'Catalog A', categories: ['albums'], supportsLiveConnector: true },
            ]}
            snapshot={{
              query: 'analog synth',
              sections: { profiles: [], playlists: [], videos: [v1, v2], shorts: [], albums: [], gifs: [], posts: [] },
              profiles: [],
              playlists: [],
              videos: [v1, v2],
              shorts: [],
              albums: [],
              gifs: [],
              posts: [],
              cursors: {},
              sourceStatus: {},
              hasMore: false,
              fetchedSources: ['streamhub'],
              loadingSources: [],
            }}
            localMatches={{ creators: [], posts: [], playlists: [] }}
            knownCreatorIds={new Set()}
            isEn={lang === 'en-US'}
            isLoadingInitial={false}
            isLoadingMore={false}
            onSelectSource={noop}
            onSelectCategory={noop}
            onChangeXPostsMode={noop}
            onLoadMore={noop}
            onOpenProfile={noop}
            onOpenXProfile={noop}
            onOpenXPostDetail={noop}
            onOpenVideo={noop}
            onOpenLightbox={noop}
            onOpenComments={noop}
            onOpenPlaylist={noop}
            onChangeSearchOptions={noop}
          />
        );
      }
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

const runner = new Module('phase2-3-frontend-fixture');
runner._compile(bundle.outputFiles[0].text, path.join(front, 'phase2-3-frontend-fixture.cjs'));
const { getTimelineSearchDicts, renderSourceOnlyCard, renderVerifiedCard, renderPhase3Search } = runner.exports;

test('Phase 2: source_only card hides fake @handle and never uses thumbnail as avatar', () => {
  const html = renderSourceOnlyCard();
  assert.ok(html.includes('Sunset Color Grading'), 'Real post title should render');
  assert.ok(!html.includes('@streamhub'), 'Fake @site handle must not render on source_only attribution');
  const avatarImgMatches = html.match(/<img[^>]*alt=""[^>]*>/g) || [];
  for (const imgTag of avatarImgMatches) {
    assert.ok(!imgTag.includes('thumb-never-avatar.jpg'), 'Thumbnail URL must never be placed in avatar img');
  }
});

test('Phase 2: verified attribution card renders real creator name, handle, and avatar', () => {
  const html = renderVerifiedCard();
  assert.ok(html.includes('Clara Motion'), 'Verified creator name should render');
  assert.ok(html.includes('av-clara.jpg'), 'Real creator avatar should render');
});

test('Phase 3: hides 0-count inactive tabs, deduplicates source pills, and renders bilingual h-8 sort buttons', () => {
  const htmlPt = renderPhase3Search('pt-BR');
  assert.ok(htmlPt.includes('data-search-category-tab="all"'), 'All category tab should render');
  assert.ok(htmlPt.includes('data-search-category-tab="videos"'), 'Non-empty Videos tab should render');
  for (const emptyCat of ['profiles', 'playlists', 'shorts', 'albums', 'gifs', 'posts']) {
    assert.ok(
      !htmlPt.includes(`data-search-category-tab="${emptyCat}"`),
      `Zero-count inactive tab "${emptyCat}" must be hidden`,
    );
  }
  assert.ok(htmlPt.includes('data-search-source-pill="streamhub"'), 'Primary StreamHub pill should render');
  assert.ok(!htmlPt.includes('data-search-source-pill="streamhub_dup"'), 'Duplicate label pill must be deduplicated');
  assert.ok(htmlPt.includes('data-search-sort-group="true"'), 'Sort segmented control should render');
  assert.ok(htmlPt.includes('Relevância') && htmlPt.includes('Recentes') && htmlPt.includes('Populares'), 'Portuguese sort labels should render');
  assert.ok(htmlPt.includes('h-8'), 'Sort group should enforce h-8 height parity');

  const htmlEn = renderPhase3Search('en-US');
  assert.ok(htmlEn.includes('Relevance') && htmlEn.includes('Recent') && htmlEn.includes('Popular'), 'English sort labels should render');
});

test('Phase 3: pt-BR and en-US timelineSearch translations have 100% key parity', () => {
  const { pt, en } = getTimelineSearchDicts();
  assert.deepEqual(Object.keys(pt).sort(), Object.keys(en).sort());
  for (const k of ['sortLabel', 'sortRelevance', 'sortRecent', 'sortPopular']) {
    assert.ok(pt[k] && en[k], `Missing bilingual key timelineSearch.${k}`);
  }
});
