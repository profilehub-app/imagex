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
      import { rankForYouPosts } from './src/services/timelineRecommendation';
      import { TimelinePostCard } from './src/components/profile-hub/timeline/TimelinePostCard';
      import { translations } from './src/i18n/translations';

      const noop = () => {};

      export { rankForYouPosts };

      export function getProfileTimelineDicts() {
        return {
          pt: translations['pt-BR'].profileTimeline,
          en: translations['en-US'].profileTimeline,
        };
      }

      export function renderCardWithAlgoReason(reasonKind) {
        const post = {
          id: 'p4-card-1',
          creatorId: 'https://streamhub.example/profile/clara-motion',
          creatorName: 'Clara Motion',
          creatorHandle: '@claramotion',
          creatorAvatar: 'https://cdn.streamhub.example/av-clara.jpg',
          creatorAttribution: 'verified',
          type: 'video',
          source: 'streamhub',
          originalUrl: 'https://streamhub.example/watch/v401',
          thumbnail: 'https://cdn.streamhub.example/t401.jpg',
          title: 'Modular Synth Live Jam',
          comments: [],
          likes: 12,
          algoReason: reasonKind ? { kind: reasonKind } : undefined,
          date: '2026-06-05',
        };
        return renderToStaticMarkup(
          <TimelinePostCard
            post={post}
            sourceLabel="StreamHub"
            onOpenProfile={noop}
            onOpenComments={noop}
            onOpenLightbox={noop}
            onNotInterested={noop}
            onShowLessCreator={noop}
            suspended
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

const runner = new Module('phase4-algo-frontend-fixture');
runner._compile(bundle.outputFiles[0].text, path.join(front, 'phase4-algo-frontend-fixture.cjs'));
const { rankForYouPosts, getProfileTimelineDicts, renderCardWithAlgoReason } = runner.exports;

test('rankForYouPosts excludes disliked items/creators and blends server algoScore + algoReason', () => {
  const posts = [
    {
      id: 'p1',
      creatorId: 'c1',
      creatorName: 'Creator One',
      creatorHandle: '@c1',
      creatorAvatar: '',
      type: 'video',
      title: 'Hidden Disliked Video',
      comments: [],
      likes: 10,
      date: '2026-06-01',
    },
    {
      id: 'p2',
      creatorId: 'c_muted',
      creatorName: 'Muted Creator',
      creatorHandle: '@cmuted',
      creatorAvatar: '',
      type: 'video',
      title: 'Muted Creator Video',
      comments: [],
      likes: 10,
      date: '2026-06-01',
    },
    {
      id: 'p3',
      creatorId: 'c2',
      creatorName: 'Creator Two',
      creatorHandle: '@c2',
      creatorAvatar: '',
      type: 'video',
      title: 'Baseline Video',
      comments: [],
      likes: 10,
      date: '2026-06-01',
    },
    {
      id: 'p4',
      creatorId: 'c3',
      creatorName: 'Creator Three',
      creatorHandle: '@c3',
      creatorAvatar: '',
      type: 'video',
      title: 'Top Recommended Video',
      comments: [],
      likes: 10,
      date: '2026-06-01',
    },
  ];

  const ranked = rankForYouPosts(posts, {
    dislikedItemIds: { p1: true },
    dislikedCreatorIds: { c_muted: true },
    algoOverridesById: {
      p3: { algoScore: 1.0, algoReason: { kind: 'fresh' } },
      p4: { algoScore: 18.0, algoReason: { kind: 'topic' } },
    },
  });

  assert.deepEqual(
    ranked.map((p) => p.id),
    ['p4', 'p3'],
  );
  assert.equal(ranked[0].algoReason?.kind, 'topic');
});

test('TimelinePostCard renders algoReason chip only when provided and non-fresh', () => {
  const topicHtml = renderCardWithAlgoReason('topic');
  assert.ok(topicHtml.includes('data-algo-reason-chip="topic"'), 'Should render topic algoReason chip');

  const creatorHtml = renderCardWithAlgoReason('creator');
  assert.ok(creatorHtml.includes('data-algo-reason-chip="creator"'), 'Should render creator algoReason chip');

  const noneHtml = renderCardWithAlgoReason(null);
  assert.ok(!noneHtml.includes('data-algo-reason-chip'), 'Should not render algoReason chip when unset');
});

test('pt-BR and en-US profileTimeline translations include Phase 4 algo keys with 100% parity', () => {
  const { pt, en } = getProfileTimelineDicts();
  assert.deepEqual(Object.keys(pt).sort(), Object.keys(en).sort());
  for (const key of [
    'notInterested',
    'showLessCreator',
    'resetAlgorithm',
    'resetAlgorithmDone',
    'algoReasonCreator',
    'algoReasonTopic',
    'algoReasonRelated',
    'algoReasonExplore',
  ]) {
    assert.ok(pt[key] && en[key], `Missing bilingual key profileTimeline.${key}`);
  }
});
