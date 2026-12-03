/**
 * Zero-dependency parser for `.m3u`, `.m3u8`, and `.csv` playlist files (Phase 6 / U3 / §10.5).
 * Enforces hard limits: MAX_PLAYLIST_FILE_BYTES = 5 MiB, MAX_PLAYLIST_ROWS = 2000.
 * Supports RFC-4180 CSV with both `,` and `;` delimiters.
 */

export const MAX_PLAYLIST_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB
export const MAX_PLAYLIST_ROWS = 2000;

export interface ParsedPlaylistRow {
  position: number;
  title: string;
  artist: string;
  album: string | null;
  duration_ms: number | null;
  source_path: string | null;
}

export interface ParsedPlaylistResult {
  format: 'm3u' | 'csv';
  rows: ParsedPlaylistRow[];
  truncated: boolean;
}

function splitArtistTitle(raw: string): { artist: string; title: string } {
  const clean = (raw || '').trim();
  const sep = clean.indexOf(' - ');
  if (sep > 0) {
    return {
      artist: clean.slice(0, sep).trim(),
      title: clean.slice(sep + 3).trim(),
    };
  }
  return { artist: '', title: clean };
}

export function parseM3uPlaylist(text: string): ParsedPlaylistResult {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const rows: ParsedPlaylistRow[] = [];
  let pendingTitle = '';
  let pendingArtist = '';
  let pendingDurationMs: number | null = null;
  let truncated = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line === '#EXTM3U') continue;

    if (line.startsWith('#EXTINF:')) {
      const rest = line.slice('#EXTINF:'.length);
      const commaIdx = rest.indexOf(',');
      const durRaw = commaIdx >= 0 ? rest.slice(0, commaIdx).trim() : rest.trim();
      const durSec = Number(durRaw.split(/\s+/)[0]);
      pendingDurationMs = Number.isFinite(durSec) && durSec > 0 ? Math.round(durSec * 1000) : null;
      const label = commaIdx >= 0 ? rest.slice(commaIdx + 1).trim() : '';
      const split = splitArtistTitle(label);
      pendingArtist = split.artist;
      pendingTitle = split.title;
      continue;
    }

    if (line.startsWith('#')) continue;

    if (rows.length >= MAX_PLAYLIST_ROWS) {
      truncated = true;
      break;
    }

    const fallbackName = line.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') || line;
    const title = pendingTitle || fallbackName;
    rows.push({
      position: rows.length + 1,
      title: title.slice(0, 300),
      artist: pendingArtist.slice(0, 300),
      album: null,
      duration_ms: pendingDurationMs,
      source_path: line.slice(0, 1024),
    });
    pendingTitle = '';
    pendingArtist = '';
    pendingDurationMs = null;
  }

  return { format: 'm3u', rows, truncated };
}

function parseCsvLines(text: string, delimiter: ',' | ';'): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) out.push(row);
      row = [];
      field = '';
    } else if (ch !== '\r') {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((cell) => cell.length > 0)) out.push(row);
  return out;
}

export function parseCsvPlaylist(text: string): ParsedPlaylistResult {
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const commaCount = (firstLine.match(/,/g) || []).length;
  const semiCount = (firstLine.match(/;/g) || []).length;
  const delimiter: ',' | ';' = semiCount > commaCount ? ';' : ',';

  const matrix = parseCsvLines(text, delimiter);
  if (matrix.length === 0) return { format: 'csv', rows: [], truncated: false };

  const headers = matrix[0].map((h) => h.toLowerCase().replace(/[^a-z0-9]+/g, '_'));
  const findCol = (names: string[]): number =>
    headers.findIndex((h) => names.some((n) => h === n || h.includes(n)));

  const titleCol = findCol(['track_name', 'title', 'song', 'track', 'musica', 'titulo', 'name']);
  const artistCol = findCol(['artist_name', 'artist', 'artists', 'artista', 'artistas']);
  const albumCol = findCol(['album_name', 'album']);
  const durCol = findCol(['duration_ms', 'track_duration', 'duration', 'duracao']);

  const hasHeader = titleCol >= 0 || artistCol >= 0;
  const startIdx = hasHeader ? 1 : 0;
  const effTitleCol = titleCol >= 0 ? titleCol : 0;
  const effArtistCol = artistCol >= 0 ? artistCol : 1;

  const rows: ParsedPlaylistRow[] = [];
  let truncated = false;

  for (let i = startIdx; i < matrix.length; i++) {
    if (rows.length >= MAX_PLAYLIST_ROWS) {
      truncated = true;
      break;
    }
    const cols = matrix[i];
    const title = (cols[effTitleCol] || '').trim();
    if (!title) continue;
    const artist = (cols[effArtistCol] || '').trim();
    const album = albumCol >= 0 ? (cols[albumCol] || '').trim() || null : null;
    let durationMs: number | null = null;
    if (durCol >= 0 && cols[durCol]) {
      const rawDur = cols[durCol].trim();
      const mmss = rawDur.match(/^(\d+):(\d{2})$/);
      if (mmss) {
        durationMs = (Number(mmss[1]) * 60 + Number(mmss[2])) * 1000;
      } else {
        const num = Number(rawDur);
        if (Number.isFinite(num) && num > 0) {
          durationMs = num < 10_000 ? Math.round(num * 1000) : Math.round(num);
        }
      }
    }
    rows.push({
      position: rows.length + 1,
      title: title.slice(0, 300),
      artist: artist.slice(0, 300),
      album: album ? album.slice(0, 300) : null,
      duration_ms: durationMs,
      source_path: null,
    });
  }

  return { format: 'csv', rows, truncated };
}

export function parsePlaylistText(filename: string, text: string): ParsedPlaylistResult {
  const byteSize =
    typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(text).length : text.length * 2;
  if (byteSize > MAX_PLAYLIST_FILE_BYTES) {
    throw new Error('playlist_file_too_large');
  }
  const lower = (filename || '').toLowerCase();
  if (lower.endsWith('.csv')) {
    return parseCsvPlaylist(text);
  }
  return parseM3uPlaylist(text);
}
