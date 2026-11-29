import { strict as assert } from 'node:assert';
import {
  createSavedMediaLookup,
  getCanonicalMediaFingerprint,
  normalizeMediaUrlForMatch,
} from '../src/services/savedMediaLookup';
import type { Album, VideoItem } from '../src/types';

const makeVideo = (overrides: Partial<VideoItem> & { id: string; title: string; folder: string }): VideoItem => ({
  filename: `${overrides.id}.mp4`,
  fileSizeBytes: 0,
  format: 'MP4',
  isFavorite: false,
  createdAt: '2026-11-29 12:00:00',
  relPath: `${overrides.folder}/${overrides.id}.mp4`,
  streamUrl: `/api/videos/${overrides.id}/stream`,
  downloadUrl: `/api/videos/${overrides.id}/download`,
  thumbnailUrl: `/api/videos/${overrides.id}/thumbnail`,
  ...overrides,
});

const makeAlbum = (overrides: Partial<Album> & { id: string; title: string; folder: string }): Album => ({
  sourceUrl: `https://portal.example/post/${overrides.id}`,
  coverImage: '',
  imageCount: 1,
  resolvedCount: 1,
  images: [],
  createdAt: '2026-11-29 12:00:00',
  tags: [],
  ...overrides,
});

// 1. Short, punctuation-only, or generic titles in earlier folders must never steal matches.
{
  const videos: VideoItem[] = [
    makeVideo({ id: 'v-punct', title: '---', folder: 'Folder Alpha' }),
    makeVideo({ id: 'v-dots', title: '...', folder: 'Folder Alpha' }),
    makeVideo({ id: 'v-generic', title: 'Video', folder: 'Folder Alpha' }),
    makeVideo({ id: 'v-res', title: '1080p', folder: 'Folder Alpha' }),
    makeVideo({ id: 'v-short', title: 'hd', folder: 'Folder Alpha' }),
    makeVideo({ id: 'v-other', title: 'Folder Alpha - Full Scene One', folder: 'Folder Alpha' }),
    makeVideo({
      id: 'v-real',
      title: 'Video by creator01',
      folder: 'Geral',
      sourceUrl: 'https://portal.example/reel/abc123/',
      streamUrl: '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example%2Fv%2Fclip_abc123.mp4%3Foh%3D111%26oe%3D222&referer=https%3A%2F%2Fportal.example%2F',
      height: 1080,
    }),
  ];

  const lookup = createSavedMediaLookup(videos, []);

  // Querying by CDN stream URL (with rotated ephemeral params) finds the real Geral entry, not Folder Alpha.
  const byCdn = lookup({
    url: 'https://cdn.example/v/clip_abc123.mp4?oh=999&oe=888',
    title: 'Video by creator01 (1080p FHD)',
    height: 1080,
    mediaType: 'video',
    includeAlbums: false,
  });
  assert.equal(byCdn.isSaved, true);
  assert.equal(byCdn.folder, 'Geral');
  assert.equal(byCdn.targetId, 'v-real');
  assert.equal(byCdn.targetView, 'videos');

  // Querying an unsaved video with a similar generic prefix must NOT falsely match Folder Alpha.
  const unsavedQuery = lookup({
    url: 'https://cdn.example/v/brand_new_clip_999.mp4',
    title: 'Video by someone_new (1080p FHD)',
    height: 1080,
    mediaType: 'video',
    includeAlbums: false,
  });
  assert.equal(unsavedQuery.isSaved, false);
}

// 2. Single-video album saved locally in Geral (sourceUrl = album pageUrl, streamUrl = /api/videos/.../stream)
// matches via pageUrl or clean title without falling back to albums.
{
  const videos: VideoItem[] = [
    makeVideo({ id: 'v-alpha', title: 'Clip 1', folder: 'Folder Alpha' }),
    makeVideo({
      id: 'v-local-geral',
      title: 'Video by creator01',
      folder: 'Geral',
      sourceUrl: 'https://portal.example/reel/local987/',
      streamUrl: '/api/videos/v-local-geral/stream',
      height: 1080,
    }),
  ];

  const lookup = createSavedMediaLookup(videos, [
    makeAlbum({ id: 'alb-alpha', title: 'Folder Alpha Collection', folder: 'Folder Alpha' }),
  ]);

  const matched = lookup({
    url: 'https://cdn.example/media/local987_stream.mp4',
    pageUrl: 'https://portal.example/reel/local987/',
    title: 'Video by creator01 (1080p FHD)',
    mediaType: 'video',
    includeAlbums: false,
  });
  assert.equal(matched.isSaved, true);
  assert.equal(matched.folder, 'Geral');
  assert.equal(matched.targetId, 'v-local-geral');
}

// 3. includeAlbums: false prevents AlbumDetailView from matching itself or another album in Gallery.
{
  const albums: Album[] = [
    makeAlbum({
      id: 'alb-1',
      title: 'Video by creator01',
      folder: 'Geral',
      sourceUrl: 'https://portal.example/reel/only-album/',
    }),
  ];
  const lookup = createSavedMediaLookup([], albums);

  const insideAlbum = lookup({
    url: 'https://cdn.example/media/only_album.mp4',
    pageUrl: 'https://portal.example/reel/only-album/',
    title: 'Video by creator01 (1080p FHD)',
    mediaType: 'video',
    includeAlbums: false,
  });
  assert.equal(insideAlbum.isSaved, false);

  const crossGallery = lookup({
    url: 'https://portal.example/reel/only-album/',
    title: 'Video by creator01 (1080p FHD)',
    mediaType: 'video',
  });
  assert.equal(crossGallery.isSaved, true);
  assert.equal(crossGallery.targetView, 'gallery');
  assert.equal(crossGallery.folder, 'Geral');
}

// 4. Fingerprint & proxy unwrapping & domain/query isolation.
{
  const fpEmpty = getCanonicalMediaFingerprint('1080p.mp4', '/api/videos/123/stream');
  assert.equal(fpEmpty, '');

  const fpSiteA = getCanonicalMediaFingerprint('Clip', 'https://site-a.example/video.mp4', 1080);
  const fpSiteB = getCanonicalMediaFingerprint('Clip', 'https://site-b.example/video.mp4', 1080);
  assert.notEqual(fpSiteA, fpSiteB);

  const fpWatch1 = getCanonicalMediaFingerprint('Clip', 'https://portal.example/watch?v=111');
  const fpWatch2 = getCanonicalMediaFingerprint('Clip', 'https://portal.example/watch?v=222');
  assert.notEqual(fpWatch1, fpWatch2);

  const fpProxied = getCanonicalMediaFingerprint(
    'Clip',
    '/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example%2Fclip_1.mp4%3Ftoken%3Dabc&referer=https%3A%2F%2Fportal.example%2F'
  );
  const fpDirect = getCanonicalMediaFingerprint('Clip', 'https://cdn.example/clip_1.mp4?token=xyz');
  assert.equal(fpProxied, fpDirect);
  assert.equal(normalizeMediaUrlForMatch('https://portal.example/'), '');
}

// 5. Same-resolution preference over earlier alternative resolution.
{
  const videos: VideoItem[] = [
    makeVideo({
      id: 'v-720',
      title: 'Concert Highlight',
      folder: 'Geral',
      sourceUrl: 'https://portal.example/watch?v=concert1',
      height: 720,
    }),
    makeVideo({
      id: 'v-1080',
      title: 'Concert Highlight',
      folder: 'Geral',
      sourceUrl: 'https://portal.example/watch?v=concert1',
      height: 1080,
    }),
  ];
  const lookup = createSavedMediaLookup(videos, []);

  const exact1080 = lookup({
    url: 'https://portal.example/watch?v=concert1',
    title: 'Concert Highlight',
    height: 1080,
    includeAlbums: false,
  });
  assert.equal(exact1080.targetId, 'v-1080');
  assert.equal(exact1080.hasAlternativeResolution, false);

  const alt4k = lookup({
    url: 'https://portal.example/watch?v=concert1',
    title: 'Concert Highlight',
    height: 2160,
    includeAlbums: false,
  });
  assert.equal(alt4k.hasAlternativeResolution, true);
}

console.log('saved-media-lookup: all precedence, sanitization, proxy, and isolation assertions passed');
