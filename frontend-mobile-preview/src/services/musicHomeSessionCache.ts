/**
 * Transient RAM-only session cache for Music Home SWR hydration.
 * Avoids refetches on Back navigation and wipes synchronously on Safe Mode teardown.
 */

import type { Shelf } from '../types/musicCatalog';
import type { R2Candidate } from './musicRecommendationEngineV2';
import { registerMusicSafetyCleanup } from './musicSafetyCleanup';

export const HOME_SWR_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const PERSONALIZED_SWR_TTL_MS = 10 * 60 * 1000; // 10 minutes

export interface HomeSessionSnapshot {
  key: string;
  remoteShelves: Shelf[];
  partialRemote: boolean;
  fetchedAt: number;
  personalizedSongs: R2Candidate[];
  personalizedKey: string;
  personalizedFetchedAt: number;
  podcastShelves: Shelf[];
}

const homeCache = new Map<string, HomeSessionSnapshot>();
const MAX_HOME_SESSION_ENTRIES = 6;

export function homeSessionKey(locale: string, market: string, contextSuffix = ''): string {
  return contextSuffix ? `${locale}|${market}|${contextSuffix}` : `${locale}|${market}`;
}

function getOrCreate(key: string): HomeSessionSnapshot {
  const existing = homeCache.get(key);
  if (existing) {
    homeCache.delete(key);
    homeCache.set(key, existing);
    return existing;
  }
  const fresh: HomeSessionSnapshot = {
    key,
    remoteShelves: [],
    partialRemote: false,
    fetchedAt: 0,
    personalizedSongs: [],
    personalizedKey: '',
    personalizedFetchedAt: 0,
    podcastShelves: [],
  };
  homeCache.set(key, fresh);
  while (homeCache.size > MAX_HOME_SESSION_ENTRIES) {
    const oldest = homeCache.keys().next().value;
    if (!oldest) break;
    homeCache.delete(oldest);
  }
  return fresh;
}

export function readHomeSessionCache(locale: string, market: string): HomeSessionSnapshot | null {
  const key = homeSessionKey(locale, market);
  const hit = homeCache.get(key);
  if (!hit) return null;
  homeCache.delete(key);
  homeCache.set(key, hit);
  return hit;
}

export function isHomeRemoteFresh(snap: HomeSessionSnapshot | null, now = Date.now()): boolean {
  if (!snap || snap.remoteShelves.length === 0 || snap.fetchedAt <= 0 || snap.partialRemote) return false;
  return now - snap.fetchedAt < HOME_SWR_TTL_MS;
}

export function isHomePersonalizedFresh(
  snap: HomeSessionSnapshot | null,
  personalizedKey: string,
  now = Date.now(),
): boolean {
  if (!snap || !personalizedKey || snap.personalizedKey !== personalizedKey || snap.personalizedFetchedAt <= 0) {
    return false;
  }
  return now - snap.personalizedFetchedAt < PERSONALIZED_SWR_TTL_MS;
}

export function writeHomeRemoteCache(
  locale: string,
  market: string,
  remoteShelves: Shelf[],
  partialRemote: boolean,
  fetchedAt = Date.now(),
): void {
  const entry = getOrCreate(homeSessionKey(locale, market));
  entry.remoteShelves = remoteShelves;
  entry.partialRemote = partialRemote;
  entry.fetchedAt = fetchedAt;
}

export function writeHomePersonalizedCache(
  locale: string,
  market: string,
  personalizedKey: string,
  personalizedSongs: R2Candidate[],
  fetchedAt = Date.now(),
): void {
  const entry = getOrCreate(homeSessionKey(locale, market));
  entry.personalizedKey = personalizedKey;
  entry.personalizedSongs = personalizedSongs;
  entry.personalizedFetchedAt = fetchedAt;
}

export function writeHomePodcastCache(locale: string, market: string, podcastShelves: Shelf[]): void {
  const entry = getOrCreate(homeSessionKey(locale, market));
  entry.podcastShelves = podcastShelves;
}

export function clearHomeSessionCache(): void {
  homeCache.clear();
}

registerMusicSafetyCleanup(clearHomeSessionCache);
