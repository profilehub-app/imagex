import assert from 'node:assert/strict';
import type { Song } from '../src/types/musicCatalog.ts';
import type { MusicQueueEntry } from '../src/types/musicHub.ts';
import type { MusicRecording } from '../src/types/musicLab.ts';
import {
  AUTOPLAY_TARGET_COUNT,
  type AutoplayOfflineIndexEntry,
  extractAutoplayRadioSeed,
  fetchAutoplayCandidates,
  pickAutoplaySeedEntry,
  shouldPopulateAutoplayQueue,
} from '../src/services/musicAutoplay.ts';
import {
  getUpcomingQueueEntry,
  isAudioElementReadyForPrefetch,
} from '../src/services/musicPlaybackCache.ts';
import {
  evaluateRecoveryOnResume,
  isNearTrackEnd,
} from '../src/services/musicPlaybackResilience.ts';

function makeEntry(id: string, overrides: Partial<MusicQueueEntry> = {}): MusicQueueEntry {
  return {
    entry_id: `qe_${id}`,
    kind: 'song',
    ref: { provider: 'youtube_music', kind: 'song', id },
    recording_id: `rec:youtube_music:${id}`,
    release_id: null,
    title: `Track ${id}`,
    version_tag: null,
    artist_display: 'Artist A',
    album_title: null,
    art: null,
    duration_ms: 138_000,
    explicit: false,
    ...overrides,
  };
}

function makeSong(id: string, overrides: Partial<Song> = {}): Song {
  return {
    ref: { provider: 'youtube_music', kind: 'song', id },
    title: `Track ${id}`,
    version_tag: null,
    artists: [{ ref: { provider: 'youtube_music', kind: 'artist', id: 'art_1' }, name: 'Artist A' }],
    album: null,
    duration_ms: 180_000,
    explicit: false,
    art: { path: `/api/cover/${id}` },
    available: true,
    can_stream: true,
    ...overrides,
  };
}

function makeRecording(id: string, overrides: Partial<MusicRecording> = {}): MusicRecording {
  return {
    recording_id: `rec:youtube_music:${id}`,
    track_id: id,
    title: `Local ${id}`,
    version_tag: null,
    recording_type: 'original',
    track_artists: ['Artist A'],
    featuring_artists: [],
    duration_ms: 180_000,
    recording_year: 2025,
    isrc: null,
    source_ref: { provider: 'youtube_music', external_id: id, url: null },
    cover_url: null,
    manual_override_fields: [],
    ...overrides,
  };
}

function makeOfflineRecord(recId: string): AutoplayOfflineIndexEntry {
  return {
    blob_key: `blob_${recId}`,
    cover_blob_key: `cover_${recId}`,
    release_id: null,
  };
}

async function runTests(): Promise<void> {
  // 1. shouldPopulateAutoplayQueue guards
  {
    const cur = makeEntry('insomnia');
    assert.equal(
      shouldPopulateAutoplayQueue({
        autoplayEnabled: true,
        safeModeEnabled: false,
        connectMode: 'local',
        currentEntry: cur,
        userQueue: [],
        contextQueue: [],
        autoplayQueue: [],
      }),
      true,
      'Must populate when autoplayEnabled=true and queues are empty',
    );

    assert.equal(
      shouldPopulateAutoplayQueue({
        autoplayEnabled: false,
        safeModeEnabled: false,
        connectMode: 'local',
        currentEntry: cur,
        userQueue: [],
        contextQueue: [],
        autoplayQueue: [],
      }),
      false,
      'Must NOT populate when autoplayEnabled=false',
    );

    assert.equal(
      shouldPopulateAutoplayQueue({
        autoplayEnabled: true,
        safeModeEnabled: true,
        connectMode: 'local',
        currentEntry: cur,
        userQueue: [],
        contextQueue: [],
        autoplayQueue: [],
      }),
      false,
      'Must NOT populate in Safe Mode',
    );

    assert.equal(
      shouldPopulateAutoplayQueue({
        autoplayEnabled: true,
        safeModeEnabled: false,
        connectMode: 'local',
        currentEntry: makeEntry('ep1', { kind: 'episode' }),
        userQueue: [],
        contextQueue: [],
        autoplayQueue: [],
      }),
      false,
      'Must NOT populate for podcast episodes',
    );

    assert.equal(
      shouldPopulateAutoplayQueue({
        autoplayEnabled: true,
        safeModeEnabled: false,
        connectMode: 'local',
        currentEntry: cur,
        userQueue: [],
        contextQueue: [makeEntry('a'), makeEntry('b'), makeEntry('c')],
        autoplayQueue: [],
      }),
      false,
      'Must wait until L1+L2 <= 2 before populating autoplay',
    );

    assert.equal(
      shouldPopulateAutoplayQueue({
        autoplayEnabled: true,
        safeModeEnabled: false,
        connectMode: 'local',
        currentEntry: cur,
        userQueue: [],
        contextQueue: [],
        autoplayQueue: [makeEntry('ap1'), makeEntry('ap2'), makeEntry('ap3')],
      }),
      false,
      'Must NOT re-fetch while autoplayQueue already has >= 3 buffered tracks',
    );

    assert.equal(
      shouldPopulateAutoplayQueue({
        autoplayEnabled: true,
        safeModeEnabled: false,
        connectMode: 'local',
        currentEntry: cur,
        userQueue: [],
        contextQueue: [],
        autoplayQueue: [],
        progressiveContextPending: true,
      }),
      false,
      'Must NOT hijack an incomplete progressive playlist',
    );
  }

  // 2. Seed extraction & tail selection
  {
    const cur = makeEntry('insomnia');
    const apTail = makeEntry('ap_tail');
    assert.equal(
      pickAutoplaySeedEntry({
        currentEntry: cur,
        userQueue: [],
        contextQueue: [],
        autoplayQueue: [makeEntry('ap_1'), apTail],
      })?.entry_id,
      apTail.entry_id,
    );
    assert.deepEqual(extractAutoplayRadioSeed(cur), { provider: 'youtube_music', songId: 'insomnia' });

    const deviceEntry = makeEntry('local_only', {
      ref: { provider: 'device', kind: 'song', id: 'local_only' },
      recording_id: 'rec_dev_1',
    });
    const recs = {
      rec_dev_1: makeRecording('yt_999', { recording_id: 'rec_dev_1' }),
    };
    assert.deepEqual(extractAutoplayRadioSeed(deviceEntry, recs), {
      provider: 'youtube_music',
      songId: 'yt_999',
    });
  }

  // 3. Online radio fetch: dedupe current/history/queues + respect explicitFilter
  {
    const cur = makeEntry('insomnia', { title: 'Insomnia', artist_display: 'Eternxlkz' });
    const hist = makeEntry('old_hit', { title: 'Old Hit', artist_display: 'Artist B' });
    let fetchedSeed = '';

    const entries = await fetchAutoplayCandidates({
      currentEntry: cur,
      userQueue: [],
      contextQueue: [],
      autoplayQueue: [],
      sessionHistory: [hist],
      recordings: {},
      offlineIndex: {},
      explicitFilter: 'hide_strict',
      offlineOnly: false,
      locale: 'pt-BR',
      market: 'BR',
      radioFetcher: async (_provider, songId) => {
        fetchedSeed = songId;
        return {
          data: {
            seed_ref: { provider: 'youtube_music', kind: 'song', id: songId },
            items: [
              makeSong('insomnia', { title: 'Insomnia', artists: [{ ref: { provider: 'youtube_music', kind: 'artist', id: 'e' }, name: 'Eternxlkz' }] }), // duplicate of current
              makeSong('insomnia_alt', { title: 'Insomnia (Slowed)', artists: [{ ref: { provider: 'youtube_music', kind: 'artist', id: 'e' }, name: 'Eternxlkz' }] }), // duplicate fingerprint
              makeSong('old_hit', { title: 'Old Hit', artists: [{ ref: { provider: 'youtube_music', kind: 'artist', id: 'b' }, name: 'Artist B' }] }), // in history
              makeSong('explicit_track', { title: 'Explicit Song', explicit: true }), // filtered out
              makeSong('unavailable_track', { title: 'Unavailable', available: false }), // filtered out
              makeSong('next_1', { title: 'SLAY!', artists: [{ ref: { provider: 'youtube_music', kind: 'artist', id: 'e' }, name: 'Eternxlkz' }] }),
              makeSong('next_2', { title: 'ENOUGH!', artists: [{ ref: { provider: 'youtube_music', kind: 'artist', id: 'e' }, name: 'Eternxlkz' }] }),
            ],
          },
          fromCache: false,
        } as Awaited<ReturnType<typeof import('../src/services/musicCatalogApi.ts').getCatalogRadio>>;
      },
    });

    assert.equal(fetchedSeed, 'insomnia');
    assert.deepEqual(
      entries.map((e) => e.ref?.id),
      ['next_1', 'next_2'],
      'Online autoplay must exclude current, duplicate fingerprints, history, explicit, and unavailable tracks',
    );
    assert.ok(entries.length <= AUTOPLAY_TARGET_COUNT);

    // Verify getUpcomingQueueEntry picks autoplayQueue[0] when enabled and L1+L2 empty
    const upcoming = getUpcomingQueueEntry({
      currentEntry: cur,
      userQueue: [],
      contextQueue: [],
      autoplayQueue: entries,
      sessionHistory: [hist],
      repeat: 'off',
      sleepTimerMode: 'off',
      autoplayEnabled: true,
    });
    assert.equal(upcoming?.ref?.id, 'next_1');
  }

  // 4. Offline-only mode (iOS Safari PWA / Android offline): never calls network, only picks offlineIndex tracks
  {
    const cur = makeEntry('insomnia', { title: 'Insomnia', artist_display: 'Eternxlkz' });
    const recOfflineSameArtist = makeRecording('off_1', {
      title: 'Offline Phonk',
      track_artists: ['Eternxlkz'],
    });
    const recOfflineOther = makeRecording('off_2', {
      title: 'Offline Chill',
      track_artists: ['Other Artist'],
    });
    const recRemoteOnly = makeRecording('rem_1', {
      title: 'Remote Only',
      track_artists: ['Eternxlkz'],
    });

    let networkCalled = false;
    const entries = await fetchAutoplayCandidates({
      currentEntry: cur,
      userQueue: [],
      contextQueue: [],
      autoplayQueue: [],
      sessionHistory: [],
      recordings: {
        [recOfflineSameArtist.recording_id]: recOfflineSameArtist,
        [recOfflineOther.recording_id]: recOfflineOther,
        [recRemoteOnly.recording_id]: recRemoteOnly,
      },
      offlineIndex: {
        [recOfflineSameArtist.recording_id]: makeOfflineRecord(recOfflineSameArtist.recording_id),
        [recOfflineOther.recording_id]: makeOfflineRecord(recOfflineOther.recording_id),
      },
      offlineOnly: true,
      locale: 'pt-BR',
      market: 'BR',
      radioFetcher: async () => {
        networkCalled = true;
        throw new Error('Must not call network when offlineOnly=true');
      },
    });

    assert.equal(networkCalled, false);
    assert.deepEqual(
      entries.map((e) => e.recording_id),
      [recOfflineSameArtist.recording_id, recOfflineOther.recording_id],
      'Offline autoplay must return only downloaded tracks and prioritize same-artist',
    );
  }

  // 5. Network failure fallback: gracefully falls back to local library
  {
    const cur = makeEntry('insomnia');
    const recFallback = makeRecording('fb_1', { title: 'Fallback Song', track_artists: ['Artist A'] });
    const entries = await fetchAutoplayCandidates({
      currentEntry: cur,
      userQueue: [],
      contextQueue: [],
      autoplayQueue: [],
      sessionHistory: [],
      recordings: { [recFallback.recording_id]: recFallback },
      offlineIndex: {},
      offlineOnly: false,
      locale: 'pt-BR',
      market: 'BR',
      radioFetcher: async () => {
        throw new Error('502 Bad Gateway');
      },
    });
    assert.deepEqual(
      entries.map((e) => e.recording_id),
      [recFallback.recording_id],
      'Must fall back to local library when radio endpoint fails',
    );
  }

  // 6. EOF detection & resume guard (prevents iOS 1:35 / -0:00 buffering/reconnect death loop)
  {
    assert.equal(isNearTrackEnd(94.6, 95.0, 1.0), true);
    assert.equal(isNearTrackEnd(95.0, 95.0, 1.0), true);
    assert.equal(isNearTrackEnd(90.0, 95.0, 1.0), false);
    assert.equal(isNearTrackEnd(3.8, 4.0, 1.0), true);
    assert.equal(isNearTrackEnd(3.0, 4.0, 1.0), false);
    assert.equal(isNearTrackEnd(NaN, 95.0, 1.0), false);
    assert.equal(isNearTrackEnd(95.0, 0, 1.0), false);

    assert.equal(
      evaluateRecoveryOnResume({
        hasEntry: true,
        isRemoteStream: true,
        isOfflineOrLocked: false,
        isRemoteControlling: false,
        status: 'buffering',
        stalledSince: Date.now() - 5000,
        reconnectExhausted: false,
        audioPaused: false,
        audioEnded: true,
        trigger: 'visibility',
      }),
      'noop',
      'Must never reconnect when audio element has already ended',
    );
  }

  // 7. iOS Safari sliding-window early prefetch readiness (15s+ buffered ahead)
  {
    const makeRanges = (pairs: [number, number][]) => ({
      length: pairs.length,
      start: (i: number) => pairs[i][0],
      end: (i: number) => pairs[i][1],
    }) as unknown as TimeRanges;

    assert.equal(
      isAudioElementReadyForPrefetch({
        readyState: 4,
        duration: 180,
        currentTime: 5,
        buffered: makeRanges([[0, 25]]),
      }),
      true,
      'Must allow prefetch once >=15s is buffered ahead on iOS sliding-window streams',
    );
    assert.equal(
      isAudioElementReadyForPrefetch({
        readyState: 4,
        duration: 180,
        currentTime: 5,
        buffered: makeRanges([[0, 10]]),
      }),
      false,
      'Must wait while active track has <15s buffered ahead',
    );
  }

  console.log('ALL MUSIC AUTOPLAY & QUEUE TESTS PASSED');
}

void runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
