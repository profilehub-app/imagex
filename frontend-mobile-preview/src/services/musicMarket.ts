/**
 * Pure regional market detection & deterministic daily shelf rotation helpers.
 * Zero DOM/Zustand dependencies so both Vite UI and Node CJS tests can import directly.
 */

export const SUPPORTED_MUSIC_MARKETS = [
  'BR',
  'ZZ',
  'US',
  'PT',
  'AR',
  'MX',
  'GB',
  'JP',
  'KR',
  'ES',
  'FR',
  'DE',
] as const;

export type SupportedMusicMarket = (typeof SUPPORTED_MUSIC_MARKETS)[number];

const SUPPORTED_SET: ReadonlySet<string> = new Set(SUPPORTED_MUSIC_MARKETS);

export const TIMEZONE_TO_MARKET: Readonly<Record<string, SupportedMusicMarket>> = {
  // Brazil
  'America/Sao_Paulo': 'BR',
  'America/Fortaleza': 'BR',
  'America/Recife': 'BR',
  'America/Bahia': 'BR',
  'America/Manaus': 'BR',
  'America/Belem': 'BR',
  'America/Cuiaba': 'BR',
  'America/Porto_Velho': 'BR',
  'America/Rio_Branco': 'BR',
  'America/Campo_Grande': 'BR',
  'America/Maceio': 'BR',
  'America/Araguaina': 'BR',
  'America/Noronha': 'BR',
  'America/Santarem': 'BR',
  'America/Boa_Vista': 'BR',
  'Brazil/East': 'BR',
  'Brazil/West': 'BR',
  'Brazil/Acre': 'BR',
  // United States
  'America/New_York': 'US',
  'America/Chicago': 'US',
  'America/Denver': 'US',
  'America/Los_Angeles': 'US',
  'America/Phoenix': 'US',
  'America/Anchorage': 'US',
  'America/Detroit': 'US',
  'America/Indiana/Indianapolis': 'US',
  'Pacific/Honolulu': 'US',
  'US/Eastern': 'US',
  'US/Central': 'US',
  'US/Mountain': 'US',
  'US/Pacific': 'US',
  // Portugal
  'Europe/Lisbon': 'PT',
  'Atlantic/Azores': 'PT',
  'Atlantic/Madeira': 'PT',
  // Mexico
  'America/Mexico_City': 'MX',
  'America/Monterrey': 'MX',
  'America/Cancun': 'MX',
  'America/Tijuana': 'MX',
  'America/Merida': 'MX',
  // UK / Japan / Korea / Spain / France / Germany
  'Europe/London': 'GB',
  'Asia/Tokyo': 'JP',
  'Asia/Seoul': 'KR',
  'Europe/Madrid': 'ES',
  'Atlantic/Canary': 'ES',
  'Europe/Paris': 'FR',
  'Europe/Berlin': 'DE',
};

export interface MarketDetectionEnv {
  languages?: readonly string[];
  timeZone?: string | null;
  appLocale?: 'pt-BR' | 'en-US';
}

function marketFromTimeZone(tz: string | null | undefined): SupportedMusicMarket | null {
  const cleaned = (tz || '').trim();
  if (!cleaned) return null;
  if (TIMEZONE_TO_MARKET[cleaned]) return TIMEZONE_TO_MARKET[cleaned];
  if (cleaned.startsWith('America/Argentina/')) return 'AR';
  return null;
}

function marketFromLanguageTag(tag: string | null | undefined): SupportedMusicMarket | null {
  const cleaned = (tag || '').trim();
  if (!cleaned) return null;
  const parts = cleaned.replace(/_/g, '-').split('-');
  for (let i = 1; i < parts.length; i += 1) {
    const seg = parts[i].toUpperCase();
    if (/^[A-Z]{2}$/.test(seg) && SUPPORTED_SET.has(seg)) {
      return seg as SupportedMusicMarket;
    }
  }
  return null;
}

/**
 * Automatically detects the user's regional catalog market without hardcoding 'BR'.
 * Priority: browser language region subtag -> IANA timezone -> app locale fallback.
 */
export function detectDefaultMusicMarket(env?: MarketDetectionEnv): SupportedMusicMarket {
  const langs = env?.languages ?? (
    typeof navigator !== 'undefined'
      ? (navigator.languages?.length ? navigator.languages : navigator.language ? [navigator.language] : [])
      : []
  );
  for (const tag of langs) {
    const m = marketFromLanguageTag(tag);
    if (m) return m;
  }

  let tz = env?.timeZone;
  if (tz === undefined) {
    try {
      tz = typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : null;
    } catch {
      tz = null;
    }
  }
  const fromTz = marketFromTimeZone(tz);
  if (fromTz) return fromTz;

  if (env?.appLocale === 'pt-BR') return 'BR';
  if (env?.appLocale === 'en-US') return 'US';
  return 'US';
}

export function resolveEffectiveMusicMarket(
  mode: 'auto' | 'manual' | undefined,
  savedMarket: string | undefined,
  env?: MarketDetectionEnv,
): string {
  const cleaned = (savedMarket || '').trim().toUpperCase();
  if (mode === 'manual' && /^[A-Z]{2}$/.test(cleaned)) {
    return cleaned;
  }
  return detectDefaultMusicMarket(env);
}

export function localDateKey(nowMs = Date.now()): string {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Deterministically rotates unranked editorial/occasion shelf items once per calendar day
 * so shelves feel alive across days while remaining stable during a session.
 */
export function rotateShelfItemsDaily<T>(
  items: readonly T[],
  shelfId: string,
  dateKey = localDateKey(),
): T[] {
  if (items.length <= 2) return [...items];
  const copy = [...items];
  let seed = hashSeed(`${shelfId}|${dateKey}`);
  for (let i = copy.length - 1; i > 0; i -= 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const j = seed % (i + 1);
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}
