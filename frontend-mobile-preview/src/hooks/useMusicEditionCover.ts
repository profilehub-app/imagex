import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Ref } from '../types/musicCatalog';
import type { MusicQueueEntry } from '../types/musicHub';
import { isMusicAccessDenied, musicAccessChanged } from '../services/musicApi';
import {
  dedupeCoverCandidates,
  exactEditionCoverCandidates,
  getQueueCoverEdition,
  isIdbCoverUri,
  localCoverReadUrl,
  normalizeEditionCoverRef,
  normalizeMusicCoverUrl,
  offlineCoverBelongsToEdition,
  selectTrackArtCandidates,
  toIdbCoverUri,
} from '../services/musicCoverArt';
import {
  getCachedSessionCoverUrl,
  getCoverBlobRevision,
  subscribeCoverBlobCache,
} from '../services/musicCoverBlobCache';
import { findUsableEditionCover, getImmediateEditionCover, requestEditionCover } from '../services/musicEditionCover';
import { hasPersistentCoverHitSync } from '../services/musicPersistentCoverCache';
import { canAttemptNetwork, subscribeServerHealth } from '../services/musicServerHealth';
import { useMusicPreferencesStore } from '../store/useMusicPreferencesStore';
import { useMusicStore } from '../store/useMusicStore';
import { selectIsMusicLockedForAudio, useContentSafetyStore } from '../store/useContentSafetyStore';

function subscribeOnline(listener: () => void): () => void {
  window.addEventListener('online', listener);
  window.addEventListener('offline', listener);
  window.addEventListener(musicAccessChanged, listener);
  const unsubscribeHealth = subscribeServerHealth(listener);
  return () => {
    window.removeEventListener('online', listener);
    window.removeEventListener('offline', listener);
    window.removeEventListener(musicAccessChanged, listener);
    unsubscribeHealth();
  };
}

function getNetworkAccess(): boolean {
  return navigator.onLine && !isMusicAccessDenied() && canAttemptNetwork();
}

export function useMusicCoverNetworkAllowed(): boolean {
  const offline = useMusicPreferencesStore((s) => s.offlineModeManual);
  const locked = useContentSafetyStore((s) => selectIsMusicLockedForAudio(s, false));
  const connected = useSyncExternalStore(subscribeOnline, getNetworkAccess, () => false);
  return connected && !offline && !locked;
}

interface ArtworkOptions {
  identity: string | null;
  edition: Ref<'album'> | null;
  candidates: Array<string | null | undefined>;
  localOnly?: boolean;
  recovery?: boolean;
  locale: 'pt-BR' | 'en-US';
}

export function useMusicEditionCover({
  identity, edition, candidates, localOnly = false, recovery = true, locale,
}: ArtworkOptions): string | null {
  const offlineManual = useMusicPreferencesStore((s) => s.offlineModeManual);
  const locked = useContentSafetyStore((s) => selectIsMusicLockedForAudio(s, localOnly));
  const connected = useSyncExternalStore(subscribeOnline, getNetworkAccess, () => false);
  const releases = useMusicStore((s) => identity && edition ? s.releases : null);
  const savedAlbums = useMusicStore((s) => identity && edition ? s.savedAlbums : null);
  const offlineIndex = useMusicStore((s) => identity && edition ? s.offlineIndex : null);
  const hydrated = useMusicStore((s) => s.hydrated);
  const allowNetwork = connected && !localOnly && !offlineManual && !locked;
  const allowed = identity && !locked;
  const editionId = edition?.id;
  const provider = edition?.provider;
  const targetIdentity = identity && JSON.stringify([identity, provider, editionId]);
  const editionCandidates = useMemo(() => editionId && provider
    ? exactEditionCoverCandidates({ kind: 'album', id: editionId, provider }, {
      releases: releases ?? undefined, savedAlbums: savedAlbums ?? undefined, offlineIndex: offlineIndex ?? undefined,
    })
    : [], [editionId, provider, releases, savedAlbums, offlineIndex]);
  const candidateKey = JSON.stringify(dedupeCoverCandidates([
    ...candidates,
    ...editionCandidates,
  ]));
  const candidateUrls = useMemo(() => JSON.parse(candidateKey) as string[], [candidateKey]);
  const getCandidateRevisions = () => candidateUrls
    .filter(isIdbCoverUri)
    .map(getCoverBlobRevision)
    .join(':');
  const cacheVersion = useSyncExternalStore(subscribeCoverBlobCache, getCandidateRevisions, getCandidateRevisions);
  const [result, setResult] = useState<{ identity: string; path: string } | null>(() => {
    if (!allowed || !targetIdentity) return null;
    const immediate = getImmediateEditionCover(candidateUrls, allowNetwork);
    return immediate ? { identity: targetIdentity, path: immediate } : null;
  });
  const lastResult = useRef<typeof result>(result);

  useEffect(() => {
    if (!allowed) return;
    const controller = new AbortController();
    const signal = controller.signal;
    const retained = lastResult.current?.identity === targetIdentity ? lastResult.current.path : null;
    void (async () => {
      const existing = await findUsableEditionCover(candidateUrls, allowNetwork, signal, retained);
      if (signal.aborted) return;
      const path = existing ?? (allowNetwork && recovery && hydrated && provider && editionId
        ? await requestEditionCover(normalizeEditionCoverRef({ kind: 'album', id: editionId, provider }), locale, signal)
        : null);
      if (signal.aborted) return;
      const next = path && targetIdentity ? { identity: targetIdentity, path } : null;
      lastResult.current = next;
      setResult((prev) => prev?.identity === next?.identity && prev?.path === next?.path ? prev : next);
    })().catch(() => undefined);
    return () => controller.abort();
  }, [targetIdentity, allowed, candidateUrls, allowNetwork, cacheVersion, provider, editionId, recovery, locale, hydrated]);

  const immediate = allowed && targetIdentity && result?.identity !== targetIdentity
    ? getImmediateEditionCover(candidateUrls, allowNetwork)
    : null;
  const effectiveResult = result?.identity === targetIdentity
    ? result
    : (immediate && targetIdentity ? { identity: targetIdentity, path: immediate } : null);

  if (!allowed || !effectiveResult || effectiveResult.identity !== targetIdentity) return null;
  const resolvedPath = effectiveResult.path;
  if (allowNetwork || isIdbCoverUri(resolvedPath) || /^(?:data:|blob:)/.test(resolvedPath)) {
    return resolvedPath;
  }
  const normalizedPath = normalizeMusicCoverUrl(resolvedPath) ?? resolvedPath;
  const readPath = localCoverReadUrl(normalizedPath) ?? normalizedPath;
  if (
    getCachedSessionCoverUrl(normalizedPath) ||
    hasPersistentCoverHitSync(normalizedPath) ||
    (readPath !== normalizedPath && (
      getCachedSessionCoverUrl(readPath) ||
      hasPersistentCoverHitSync(readPath)
    ))
  ) {
    return normalizedPath;
  }
  return null;
}

export function useMusicPlayerCover(entry: MusicQueueEntry | null, locale: 'pt-BR' | 'en-US', localOnly = false): string | null {
  const releases = useMusicStore((s) => entry?.kind === 'song' && !entry.album_ref ? s.releases : null);
  const offline = useMusicStore((s) => entry?.recording_id ? s.offlineIndex[entry.recording_id] : undefined);
  const recordingCover = useMusicStore((s) => entry?.recording_id ? s.recordings[entry.recording_id]?.cover_url : null);
  const edition = useMemo(() => entry?.kind === 'song' ? getQueueCoverEdition(entry, releases ?? {}, offline) : null,
    [entry, releases, offline]);
  const offlineMatches = edition
    ? Boolean(offline?.release_id && offlineCoverBelongsToEdition(edition, offline))
    : Boolean(
        offline &&
          (!offline.audio_source ||
            !entry?.ref ||
            (entry.ref.provider === offline.audio_source.provider &&
              entry.ref.id === offline.audio_source.id)),
      );
  const recordingCoverMatches = !entry?.catalogOccurrence && !edition;
  const offlineCover = offlineMatches ? offline?.cover_blob_key : null;
  const legacyOfflineCover = edition && offline && offline.release_id === null ? offline.cover_blob_key : null;
  const offlineTrackCoverUri = offline && entry?.recording_id ? toIdbCoverUri(`track-cover:${entry.recording_id}`) : null;
  const suppliedCover = offlineMatches || (!entry?.catalogOccurrence && entry?.cover_blob_key !== offline?.cover_blob_key)
    ? entry?.cover_blob_key : null;
  const own = entry?.artOwner || entry?.catalogOccurrence
    ? selectTrackArtCandidates({ ref: entry.ref, edition }, [{ path: entry.art?.path, owner: entry.artOwner }])
    : [entry?.art?.path];
  const rawCandidates: Array<string | null | undefined> = [
    ...own,
    recordingCoverMatches ? recordingCover : null,
    toIdbCoverUri(suppliedCover),
    toIdbCoverUri(offlineCover),
    toIdbCoverUri(legacyOfflineCover),
    offlineTrackCoverUri,
    entry?.album_art?.path,
  ];
  const orderedCandidates = [
    ...rawCandidates.filter((c) => isIdbCoverUri(c)),
    ...rawCandidates.filter((c) => !isIdbCoverUri(c)),
  ];
  return useMusicEditionCover({
    identity: entry?.entry_id ?? null,
    edition,
    locale,
    localOnly,
    candidates: orderedCandidates,
  });
}
