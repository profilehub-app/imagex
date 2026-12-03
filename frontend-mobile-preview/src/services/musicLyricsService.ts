/**
 * Synchronized Lyrics (LRC) & Audiobook Chapters Service (Phase 11 / U7 — Plan 3 §4.4, §5.7).
 */

import type { AudiobookChapter, LyricsCacheRecord, LyricsLine } from '../types/musicHub';

const TIMESTAMP_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const OFFSET_RE = /^\[offset:\s*([+-]?\d+)\s*\]$/i;
const META_TAG_RE = /^\[(ar|ti|al|by|re|ve|length):.*\]$/i;

function parseTimestampMs(minStr: string, secStr: string, fracStr?: string): number {
  const m = Number.parseInt(minStr, 10) || 0;
  const s = Number.parseInt(secStr, 10) || 0;
  let ms = 0;
  if (fracStr) {
    if (fracStr.length === 1) ms = Number.parseInt(fracStr, 10) * 100;
    else if (fracStr.length === 2) ms = Number.parseInt(fracStr, 10) * 10;
    else ms = Number.parseInt(fracStr.slice(0, 3), 10);
  }
  return (m * 60 + s) * 1000 + ms;
}

/**
 * Pure LRC / plain text parser (mirrors backend `lyrics_parser.py`).
 */
export function parseLrcText(rawText: string): {
  synced: boolean;
  format: 'lrc' | 'plain' | 'none';
  lines: LyricsLine[];
  plain_text: string;
} {
  const normalized = (rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!normalized) {
    return { synced: false, format: 'none', lines: [], plain_text: '' };
  }

  let offsetMs = 0;
  const syncedLines: LyricsLine[] = [];
  const plainLines: string[] = [];

  for (const rawLine of normalized.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const offMatch = line.match(OFFSET_RE);
    if (offMatch) {
      offsetMs = Number.parseInt(offMatch[1], 10) || 0;
      continue;
    }
    if (META_TAG_RE.test(line)) continue;

    TIMESTAMP_RE.lastIndex = 0;
    const timestamps: number[] = [];
    let match: RegExpExecArray | null;
    while ((match = TIMESTAMP_RE.exec(line)) !== null) {
      timestamps.push(Math.max(0, parseTimestampMs(match[1], match[2], match[3]) - offsetMs));
    }

    if (timestamps.length > 0) {
      const text = line.replace(TIMESTAMP_RE, '').trim();
      for (const ts of timestamps) {
        syncedLines.push({ start_ms: ts, text });
      }
      if (text) plainLines.push(text);
    } else {
      plainLines.push(line);
    }
  }

  if (syncedLines.length > 0) {
    syncedLines.sort((a, b) => (a.start_ms ?? 0) - (b.start_ms ?? 0));
    return {
      synced: true,
      format: 'lrc',
      lines: syncedLines,
      plain_text: syncedLines.map((l) => l.text).filter(Boolean).join('\n'),
    };
  }

  return {
    synced: false,
    format: 'plain',
    lines: plainLines.map((text) => ({ start_ms: null, text })),
    plain_text: plainLines.join('\n'),
  };
}

/**
 * O(log N) binary search for the active lyric line index at `currentTimeMs`.
 * Returns `-1` when before the first line or when lyrics are unsynced.
 */
export function findActiveLyricIndex(lines: readonly LyricsLine[], currentTimeMs: number): number {
  if (!lines.length || currentTimeMs < 0) return -1;
  if (lines[0].start_ms === null) return -1;

  let lo = 0;
  let hi = lines.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const start = lines[mid].start_ms ?? Number.MAX_SAFE_INTEGER;
    if (start <= currentTimeMs) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/**
 * Find a short matching excerpt inside cached plain lyrics for Search (`Letra: "…"`).
 */
export function findLyricsMatchSnippet(plainText: string, query: string, maxLen = 72): string | null {
  const q = (query || '').trim().toLowerCase();
  if (q.length < 3 || !plainText) return null;
  for (const rawLine of plainText.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.toLowerCase().includes(q)) {
      return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
    }
  }
  return null;
}

export async function fetchStructuredLyricsApi(
  trackId: string,
  recordingId: string,
): Promise<LyricsCacheRecord | null> {
  try {
    const res = await fetch(`/api/music/tracks/${encodeURIComponent(trackId)}/lyrics?format=structured`, {
      credentials: 'same-origin',
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!Array.isArray(data?.lines) || data.lines.length === 0) return null;
    return {
      recording_id: recordingId,
      track_id: trackId,
      synced: Boolean(data.synced),
      format: data.format || (data.synced ? 'lrc' : 'plain'),
      lines: data.lines,
      plain_text: String(data.plain_text || data.text || ''),
      updated_at: Date.now(),
    };
  } catch {
    return null;
  }
}

export async function lookupRemoteLyricsApi(
  title: string,
  artist: string,
  durationSec: number | null,
  recordingId: string,
): Promise<LyricsCacheRecord | null> {
  const cleanTitle = (title || '').trim();
  if (!cleanTitle) return null;
  try {
    const params = new URLSearchParams({ title: cleanTitle });
    if (artist?.trim()) params.set('artist', artist.trim());
    if (durationSec && durationSec > 0) params.set('duration_sec', String(Math.round(durationSec)));
    const res = await fetch(`/api/music/lyrics/lookup?${params.toString()}`, {
      credentials: 'same-origin',
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!Array.isArray(data?.lines) || data.lines.length === 0) return null;
    const normalizedLines: LyricsLine[] = data.lines.map(
      (ln: { start_ms?: number | null; time_ms?: number | null; text?: string }) => ({
        start_ms: typeof ln.start_ms === 'number' ? ln.start_ms : typeof ln.time_ms === 'number' ? ln.time_ms : null,
        text: String(ln.text || ''),
      }),
    );
    return {
      recording_id: recordingId,
      track_id: null,
      synced: Boolean(data.synced),
      format: data.synced ? 'lrc' : 'plain',
      lines: normalizedLines,
      plain_text: String(data.plain_text || data.text || ''),
      updated_at: Date.now(),
    };
  } catch {
    return null;
  }
}

export async function fetchTrackChaptersApi(trackId: string): Promise<AudiobookChapter[]> {
  try {
    const res = await fetch(`/api/music/tracks/${encodeURIComponent(trackId)}/chapters`, {
      credentials: 'same-origin',
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.chapters) ? data.chapters : [];
  } catch {
    return [];
  }
}
