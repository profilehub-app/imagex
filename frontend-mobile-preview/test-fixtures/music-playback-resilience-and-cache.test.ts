import assert from 'node:assert/strict';
import type { MusicQueueEntry } from '../src/types/musicHub.ts';
import {
  MAX_RECONNECT_ATTEMPTS,
  appendCacheBustParam,
  computeReconnectDelayMs,
  createBoundedReconnectController,
  evaluateRecoveryOnResume,
} from '../src/services/musicPlaybackResilience.ts';
import {
  MusicPlaybackCache,
  MusicPrefetchCoordinator,
  getPlaybackCacheKey,
  getUpcomingQueueEntry,
  isAudioElementFullyLoaded,
} from '../src/services/musicPlaybackCache.ts';

function makeEntry(id: string, overrides: Partial<MusicQueueEntry> = {}): MusicQueueEntry {
  return {
    entry_id: `qe_${id}`,
    kind: 'song',
    ref: { provider: 'youtube_music', kind: 'song', id },
    recording_id: `rec_${id}`,
    release_id: null,
    title: `Track ${id}`,
    version_tag: null,
    artist_display: 'Artist',
    album_title: null,
    art: null,
    duration_ms: 180_000,
    explicit: false,
    ...overrides,
  };
}

function makeBlob(sizeBytes: number, type = 'audio/mp4'): Blob {
  return new Blob([new Uint8Array(sizeBytes)], { type });
}

async function runTests(): Promise<void> {
  // ── 1. Bounded Auto-Reconnect: exponential backoff & finite exhaustion ─────
  {
    assert.equal(computeReconnectDelayMs(1), 1000);
    assert.equal(computeReconnectDelayMs(2), 2000);
    assert.equal(computeReconnectDelayMs(3), 4000);
    assert.equal(computeReconnectDelayMs(4), 8000);
    assert.equal(computeReconnectDelayMs(5), 8000); // capped at maxDelayMs

    const url1 = appendCacheBustParam('/api/music/stream/abc12345678?device=dev1&r=111', 2, 9999, true);
    assert.equal(url1, '/api/music/stream/abc12345678?device=dev1&_r=9999_2&refresh=1');

    const scheduledDelays: number[] = [];
    const pendingTimers: Array<{ id: number; fn: () => void; cancelled: boolean }> = [];
    let nextTimerId = 1;

    const states: Array<{ attempt: number; maxAttempts: number; exhausted: boolean }> = [];
    const attemptsRun: number[] = [];
    let exhaustedCalls = 0;

    const rc = createBoundedReconnectController(
      {
        onStateChange: (s) => states.push({ ...s }),
        onExecuteAttempt: async ({ attempt }) => {
          attemptsRun.push(attempt);
          return false; // simulate immediate failure so next bounded retry is scheduled
        },
        onExhausted: () => {
          exhaustedCalls += 1;
        },
      },
      {
        maxAttempts: MAX_RECONNECT_ATTEMPTS,
        baseDelayMs: 1000,
        maxDelayMs: 8000,
        setTimer: (fn, ms) => {
          scheduledDelays.push(ms);
          const rec = { id: nextTimerId++, fn, cancelled: false };
          pendingTimers.push(rec);
          return rec.id as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimer: (id) => {
          const rec = pendingTimers.find((t) => t.id === (id as unknown as number));
          if (rec) rec.cancelled = true;
        },
      },
    );

    rc.reset(1);
    assert.equal(rc.scheduleRetry(1, 'stall', { immediate: true }), true);

    // Drain all scheduled timers (guard against infinite loop!)
    let guard = 0;
    while (pendingTimers.some((t) => !t.cancelled) && guard < 20) {
      guard += 1;
      const next = pendingTimers.find((t) => !t.cancelled)!;
      next.cancelled = true;
      next.fn();
      await Promise.resolve();
      await Promise.resolve();
    }

    assert.deepEqual(attemptsRun, [1, 2, 3, 4]);
    assert.deepEqual(scheduledDelays, [0, 2000, 4000, 8000]);
    assert.equal(exhaustedCalls, 1);
    assert.equal(rc.exhausted, true);
    assert.equal(rc.attempt, MAX_RECONNECT_ATTEMPTS);
    assert.equal(states[states.length - 1].exhausted, true);

    // Further non-reset retries must NOT loop
    assert.equal(rc.scheduleRetry(1, 'stall'), false);
    assert.equal(attemptsRun.length, 4);

    // markRecovered resets state cleanly
    rc.markRecovered(1);
    assert.equal(rc.attempt, 0);
    assert.equal(rc.exhausted, false);
  }

  // ── 2. Visibility & Online Recovery Policy ─────────────────────────────────
  {
    // Healthy playing track -> noop
    assert.equal(
      evaluateRecoveryOnResume({
        hasEntry: true,
        isRemoteStream: true,
        isOfflineOrLocked: false,
        isRemoteControlling: false,
        status: 'playing',
        stalledSince: null,
        reconnectExhausted: false,
        audioPaused: false,
        audioEnded: false,
        trigger: 'visibility',
      }),
      'noop',
    );

    // Stuck in resolving/stalled when returning to foreground -> retry_immediate
    assert.equal(
      evaluateRecoveryOnResume({
        hasEntry: true,
        isRemoteStream: true,
        isOfflineOrLocked: false,
        isRemoteControlling: false,
        status: 'resolving',
        stalledSince: Date.now() - 12_000,
        reconnectExhausted: false,
        audioPaused: true,
        audioEnded: false,
        trigger: 'visibility',
      }),
      'retry_immediate',
    );

    // Exhausted in background when returning to foreground -> retry_immediate_reset
    assert.equal(
      evaluateRecoveryOnResume({
        hasEntry: true,
        isRemoteStream: true,
        isOfflineOrLocked: false,
        isRemoteControlling: false,
        status: 'error',
        stalledSince: Date.now() - 30_000,
        reconnectExhausted: true,
        audioPaused: true,
        audioEnded: false,
        trigger: 'visibility',
      }),
      'retry_immediate_reset',
    );

    // Offline/paused -> noop
    assert.equal(
      evaluateRecoveryOnResume({
        hasEntry: true,
        isRemoteStream: true,
        isOfflineOrLocked: false,
        isRemoteControlling: false,
        status: 'paused',
        stalledSince: null,
        reconnectExhausted: false,
        audioPaused: true,
        audioEnded: false,
        trigger: 'online',
      }),
      'noop',
    );
  }

  // ── 3. LRU Previous-Track Playback Cache & Safe ObjectURL Revocation ───────
  {
    let urlCounter = 0;
    const revoked: string[] = [];
    const cache = new MusicPlaybackCache({
      maxEntries: 3,
      maxTotalBytes: 2 * 1024 * 1024, // 2 MB
      maxEntryBytes: 1024 * 1024, // 1 MB
      createObjectUrl: () => `blob:test-${++urlCounter}`,
      revokeObjectUrl: (url) => revoked.push(url),
    });

    const keyA = getPlaybackCacheKey(makeEntry('A'))!;
    const keyB = getPlaybackCacheKey(makeEntry('B'))!;
    const keyC = getPlaybackCacheKey(makeEntry('C'))!;
    const keyD = getPlaybackCacheKey(makeEntry('D'))!;

    assert.equal(cache.put(keyA, makeBlob(500_000)), true);
    assert.equal(cache.put(keyB, makeBlob(500_000)), true);
    assert.equal(cache.put(keyC, makeBlob(500_000)), true);
    assert.equal(cache.size, 3);

    // Acquire Track A (moves A to MRU and pins it)
    const hitA = cache.acquireUrl(keyA);
    assert.ok(hitA);
    assert.equal(hitA.url, 'blob:test-1');

    // Acquire & release Track B (creates URL so we can verify revocation on eviction)
    const hitB = cache.acquireUrl(keyB);
    assert.ok(hitB);
    cache.releaseUrl(hitB.url);

    // Touch Track A again so Track C is LRU, then insert Track D -> evicts Track C (not pinned A!)
    const hitA2 = cache.acquireUrl(keyA);
    assert.equal(hitA2?.url, hitA.url);
    cache.releaseUrl(hitA2?.url);

    assert.equal(cache.put(keyD, makeBlob(500_000)), true);
    assert.equal(cache.size, 3);
    assert.equal(cache.has(keyA), true);
    assert.equal(cache.has(keyC), false); // C was LRU

    // Insert Track E -> evicts B and revokes B's ObjectURL
    const keyE = getPlaybackCacheKey(makeEntry('E'))!;
    assert.equal(cache.put(keyE, makeBlob(500_000)), true);
    assert.equal(cache.has(keyB), false);
    assert.ok(revoked.includes(hitB.url), 'Evicted unpinned ObjectURL must be revoked');

    // Clear while A is still pinned -> A is NOT revoked until releaseUrl(hitA.url)
    cache.clear();
    assert.equal(cache.size, 0);
    assert.equal(revoked.includes(hitA.url), false, 'Pinned ObjectURL must not be revoked while active');
    cache.releaseUrl(hitA.url);
    assert.equal(revoked.includes(hitA.url), true, 'Evicted pinned ObjectURL must be revoked on release');

    // Oversized entry rejected
    assert.equal(cache.put('too_big', makeBlob(1_500_000)), false);
  }

  // ── 4. Proactive Next-Track Prefetch Trigger, Deduplication & Cancellation ─
  {
    const a = makeEntry('A');
    const b = makeEntry('B');
    const c = makeEntry('C');

    // Queue priority: userQueue > contextQueue > repeat='all' > autoplayQueue
    assert.equal(
      getUpcomingQueueEntry({
        currentEntry: a,
        userQueue: [b],
        contextQueue: [c],
        autoplayQueue: [],
        sessionHistory: [],
        repeat: 'off',
        sleepTimerMode: 'off',
        autoplayEnabled: true,
      })?.entry_id,
      b.entry_id,
    );
    assert.equal(
      getUpcomingQueueEntry({
        currentEntry: a,
        userQueue: [],
        contextQueue: [c],
        autoplayQueue: [],
        sessionHistory: [],
        repeat: 'one',
        sleepTimerMode: 'off',
        autoplayEnabled: true,
      }),
      null,
    );

    // Fully-loaded detection
    const mockBuffered = (endSec: number) =>
      ({
        length: 1,
        start: () => 0,
        end: () => endSec,
      }) as unknown as TimeRanges;
    assert.equal(
      isAudioElementFullyLoaded({ readyState: 3, duration: 180, buffered: mockBuffered(180) }),
      false,
    );
    assert.equal(
      isAudioElementFullyLoaded({ readyState: 4, duration: 180, buffered: mockBuffered(90) }),
      false,
    );
    assert.equal(
      isAudioElementFullyLoaded({ readyState: 4, duration: 180, buffered: mockBuffered(179) }),
      true,
    );
    assert.equal(isAudioElementFullyLoaded(null, { isLocalOrCached: true }), true);

    // Prefetch coordinator: abort in-flight when next track changes, then cache new next track
    const cache = new MusicPlaybackCache({
      maxEntries: 5,
      maxTotalBytes: 10 * 1024 * 1024,
      maxEntryBytes: 5 * 1024 * 1024,
      createObjectUrl: () => 'blob:prefetched',
      revokeObjectUrl: () => undefined,
    });

    const abortedSignals: boolean[] = [];
    let fetchCalls = 0;

    const coordinator = new MusicPrefetchCoordinator({
      cache,
      normalizeBlob: async (blob) => blob,
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        fetchCalls += 1;
        const sig = init?.signal;
        if (String(url).includes('/B')) {
          // Hang until aborted
          return await new Promise<Response>((_resolve, reject) => {
            sig?.addEventListener('abort', () => {
              abortedSignals.push(true);
              reject(new Error('Aborted'));
            });
          });
        }
        const blob = makeBlob(2048);
        return {
          ok: true,
          headers: new Headers({ 'content-length': String(blob.size) }),
          blob: async () => blob,
        } as unknown as Response;
      }) as typeof fetch,
    });

    // Start prefetch for Track B (hangs)
    const pB = coordinator.prefetch(b, async () => '/api/music/stream/B');
    await Promise.resolve();
    assert.equal(coordinator.activeKey, getPlaybackCacheKey(b));

    // Next track changes to Track C -> must abort Track B's fetch and cache Track C!
    const okC = await coordinator.prefetch(c, async () => '/api/music/stream/C');
    const okB = await pB;

    assert.equal(okB, false);
    assert.equal(abortedSignals.length, 1, 'Previous in-flight prefetch must be aborted');
    assert.equal(okC, true);
    assert.equal(cache.has(getPlaybackCacheKey(c)), true);
    assert.equal(cache.has(getPlaybackCacheKey(b)), false);

    // Re-prefetching Track C must be a zero-network cache hit
    const callsBefore = fetchCalls;
    const okC2 = await coordinator.prefetch(c, async () => '/api/music/stream/C');
    assert.equal(okC2, true);
    assert.equal(fetchCalls, callsBefore, 'Already-cached track must not trigger a network fetch');
  }

  // ── 5. Prefetch Failure Cooldown, Retry Cap, Oversized Skip & Abort Fairness ─
  {
    let fakeNow = 100_000;
    const cache = new MusicPlaybackCache({
      maxEntries: 5,
      maxTotalBytes: 10 * 1024 * 1024,
      maxEntryBytes: 1024 * 1024, // 1 MB limit for test
      createObjectUrl: () => 'blob:prefetch-test',
      revokeObjectUrl: () => undefined,
    });

    let failFetchCalls = 0;
    let oversizedFetchCalls = 0;
    let abortFetchCalls = 0;
    let abortTargetShouldHang = true;

    const coordinator = new MusicPrefetchCoordinator({
      cache,
      now: () => fakeNow,
      maxRetriesPerKey: 2,
      retryCooldownsMs: [15_000, 45_000],
      normalizeBlob: async (blob) => blob,
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        const s = String(url);
        if (s.includes('/FAIL')) {
          failFetchCalls += 1;
          return { ok: false, status: 502, headers: new Headers() } as unknown as Response;
        }
        if (s.includes('/BIG')) {
          oversizedFetchCalls += 1;
          return {
            ok: true,
            headers: new Headers({ 'content-length': String(2 * 1024 * 1024) }),
            body: { cancel: async () => undefined },
          } as unknown as Response;
        }
        if (s.includes('/ABORTABLE')) {
          abortFetchCalls += 1;
          if (abortTargetShouldHang) {
            return await new Promise<Response>((_res, rej) => {
              init?.signal?.addEventListener('abort', () => rej(new Error('Aborted')));
            });
          }
          const blob = makeBlob(1024);
          return {
            ok: true,
            headers: new Headers({ 'content-length': String(blob.size) }),
            blob: async () => blob,
          } as unknown as Response;
        }
        const blob = makeBlob(1024);
        return {
          ok: true,
          headers: new Headers({ 'content-length': String(blob.size) }),
          blob: async () => blob,
        } as unknown as Response;
      }) as typeof fetch,
    });

    // (a) Failed prefetch respects cooldown & retry cap (no 4 Hz retry storm)
    const failEntry = makeEntry('FAIL');
    assert.equal(await coordinator.prefetch(failEntry, async () => '/api/music/stream/FAIL'), false);
    assert.equal(failFetchCalls, 1);

    // Simulate 10 rapid onTimeUpdate calls at 250ms intervals (4 Hz) -> 0 extra fetches!
    for (let i = 0; i < 10; i += 1) {
      fakeNow += 250;
      assert.equal(await coordinator.prefetch(failEntry, async () => '/api/music/stream/FAIL'), false);
    }
    assert.equal(failFetchCalls, 1, 'Cooldown must block 4 Hz retry storm');

    // Advance past first 15s cooldown -> 2nd (and final) attempt executes
    fakeNow += 15_000;
    assert.equal(await coordinator.prefetch(failEntry, async () => '/api/music/stream/FAIL'), false);
    assert.equal(failFetchCalls, 2);

    // Even after advancing past 45s cooldown -> permanently capped at maxRetriesPerKey=2 until reset()
    fakeNow += 120_000;
    assert.equal(await coordinator.prefetch(failEntry, async () => '/api/music/stream/FAIL'), false);
    assert.equal(failFetchCalls, 2, 'Retry cap must stop retries after maxRetriesPerKey');

    // (b) Oversized track (> maxSingleEntryBytes) is permanently skipped on subsequent calls
    const bigEntry = makeEntry('BIG');
    assert.equal(await coordinator.prefetch(bigEntry, async () => '/api/music/stream/BIG'), false);
    assert.equal(oversizedFetchCalls, 1);
    assert.equal(coordinator.isOversized(getPlaybackCacheKey(bigEntry)), true);

    fakeNow += 600_000;
    assert.equal(await coordinator.prefetch(bigEntry, async () => '/api/music/stream/BIG'), false);
    assert.equal(oversizedFetchCalls, 1, 'Oversized track must not be re-fetched');

    // (c) Intentional abort on queue change does NOT blacklist or cool down the aborted key
    const abortableEntry = makeEntry('ABORTABLE');
    const otherEntry = makeEntry('OTHER');
    const pAbort = coordinator.prefetch(abortableEntry, async () => '/api/music/stream/ABORTABLE');
    await Promise.resolve();
    // Queue changes to otherEntry -> aborts abortableEntry
    assert.equal(await coordinator.prefetch(otherEntry, async () => '/api/music/stream/OTHER'), true);
    assert.equal(await pAbort, false);
    assert.equal(abortFetchCalls, 1);

    // Immediately re-prefetching abortableEntry (no time advance!) must succeed without cooldown
    abortTargetShouldHang = false;
    assert.equal(await coordinator.prefetch(abortableEntry, async () => '/api/music/stream/ABORTABLE'), true);
    assert.equal(abortFetchCalls, 2, 'Intentional abort must not penalize or cool down aborted key');
    assert.equal(cache.has(getPlaybackCacheKey(abortableEntry)), true);

    // reset() clears oversized blocklist and failure caps
    coordinator.reset();
    assert.equal(coordinator.isOversized(getPlaybackCacheKey(bigEntry)), false);
  }

  // ── 6. Same-Track Re-Acquire + Unconditional Release Balances pinCount ─────
  {
    let counter = 0;
    const revokedUrls: string[] = [];
    const cache = new MusicPlaybackCache({
      maxEntries: 2,
      maxTotalBytes: 4 * 1024 * 1024,
      maxEntryBytes: 1024 * 1024,
      createObjectUrl: () => `blob:pin-balance-${++counter}`,
      revokeObjectUrl: (u) => revokedUrls.push(u),
    });

    const keyA = getPlaybackCacheKey(makeEntry('PIN_A'))!;
    const keyB = getPlaybackCacheKey(makeEntry('PIN_B'))!;
    const keyC = getPlaybackCacheKey(makeEntry('PIN_C'))!;
    cache.put(keyA, makeBlob(10_000));

    // Simulate iOS tap handler re-tapping the same cached track 5 times
    let activeUrl: string | null = null;
    for (let i = 0; i < 5; i += 1) {
      const hit = cache.acquireUrl(keyA)!;
      const prev = activeUrl;
      activeUrl = hit.url;
      if (prev) cache.releaseUrl(prev); // unconditional release even when prev === activeUrl
    }
    // Release final active pin when switching away from Track A
    cache.releaseUrl(activeUrl);

    // Now Track A has pinCount === 0, so inserting Track B & Track C must evict & revoke Track A
    cache.put(keyB, makeBlob(10_000));
    cache.put(keyC, makeBlob(10_000));
    assert.equal(cache.has(keyA), false, 'Track A must be evicted once pinCount returns to 0');
    assert.ok(revokedUrls.includes(activeUrl!), 'Evicted Track A ObjectURL must be revoked');
  }

  console.log('ALL MUSIC PLAYBACK RESILIENCE & CACHE TESTS PASSED');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
