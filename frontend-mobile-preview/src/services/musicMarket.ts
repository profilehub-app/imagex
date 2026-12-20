/**
 * Pure global regional market detection & deterministic daily shelf rotation helpers.
 * Zero DOM/Zustand dependencies so both Vite UI and Node CJS tests can import directly.
 *
 * Detection order (local-first, zero external tracking):
 *   1. Manual override (`mode === 'manual'`)
 *   2. Optional local device region hint (coarsened in RAM; coordinates never stored/sent)
 *   3. IANA timezone (`Intl.DateTimeFormat().resolvedOptions().timeZone`)
 *   4. Browser language region subtag (`navigator.languages`, e.g. pt-PT, es-CO, ja-JP)
 *   5. App locale fallback (`pt-BR` -> BR, `en-US` -> US), else Global (`ZZ`)
 */

export const SUPPORTED_MUSIC_MARKETS = [
  'ZZ',
  'BR',
  'US',
  'CA',
  'MX',
  'AR',
  'CO',
  'CL',
  'PE',
  'UY',
  'PY',
  'BO',
  'EC',
  'GT',
  'CR',
  'DO',
  'PA',
  'PT',
  'ES',
  'GB',
  'IE',
  'FR',
  'DE',
  'IT',
  'NL',
  'BE',
  'CH',
  'AT',
  'SE',
  'NO',
  'DK',
  'FI',
  'PL',
  'CZ',
  'HU',
  'RO',
  'GR',
  'TR',
  'UA',
  'JP',
  'KR',
  'IN',
  'ID',
  'PH',
  'TH',
  'VN',
  'MY',
  'SG',
  'TW',
  'AU',
  'NZ',
  'ZA',
  'NG',
  'KE',
  'EG',
  'IL',
  'AE',
  'SA',
] as const;

export type SupportedMusicMarket = (typeof SUPPORTED_MUSIC_MARKETS)[number];

export type MarketDetectionSource =
  | 'manual'
  | 'local_geo'
  | 'timezone'
  | 'language'
  | 'app_locale'
  | 'global_fallback';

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
  'America/Eirunepe': 'BR',
  'Brazil/East': 'BR',
  'Brazil/West': 'BR',
  'Brazil/Acre': 'BR',
  'Brazil/DeNoronha': 'BR',
  // United States
  'America/New_York': 'US',
  'America/Chicago': 'US',
  'America/Denver': 'US',
  'America/Los_Angeles': 'US',
  'America/Phoenix': 'US',
  'America/Anchorage': 'US',
  'America/Detroit': 'US',
  'America/Boise': 'US',
  'America/Juneau': 'US',
  'America/Sitka': 'US',
  'America/Nome': 'US',
  'America/Adak': 'US',
  'America/Menominee': 'US',
  'America/Indiana/Indianapolis': 'US',
  'America/Kentucky/Louisville': 'US',
  'Pacific/Honolulu': 'US',
  'US/Eastern': 'US',
  'US/Central': 'US',
  'US/Mountain': 'US',
  'US/Pacific': 'US',
  'US/Alaska': 'US',
  'US/Hawaii': 'US',
  // Canada
  'America/Toronto': 'CA',
  'America/Vancouver': 'CA',
  'America/Montreal': 'CA',
  'America/Edmonton': 'CA',
  'America/Winnipeg': 'CA',
  'America/Halifax': 'CA',
  'America/St_Johns': 'CA',
  'America/Regina': 'CA',
  'America/Moncton': 'CA',
  'America/Whitehorse': 'CA',
  'America/Yellowknife': 'CA',
  'America/Iqaluit': 'CA',
  // Mexico
  'America/Mexico_City': 'MX',
  'America/Monterrey': 'MX',
  'America/Cancun': 'MX',
  'America/Tijuana': 'MX',
  'America/Merida': 'MX',
  'America/Hermosillo': 'MX',
  'America/Chihuahua': 'MX',
  'America/Mazatlan': 'MX',
  'America/Ciudad_Juarez': 'MX',
  'America/Matamoros': 'MX',
  'America/Ojinaga': 'MX',
  'America/Bahia_Banderas': 'MX',
  // South & Central America
  'America/Bogota': 'CO',
  'America/Santiago': 'CL',
  'America/Punta_Arenas': 'CL',
  'Pacific/Easter': 'CL',
  'America/Lima': 'PE',
  'America/Montevideo': 'UY',
  'America/Asuncion': 'PY',
  'America/La_Paz': 'BO',
  'America/Guayaquil': 'EC',
  'Pacific/Galapagos': 'EC',
  'America/Guatemala': 'GT',
  'America/Costa_Rica': 'CR',
  'America/Santo_Domingo': 'DO',
  'America/Panama': 'PA',
  // Europe
  'Europe/Lisbon': 'PT',
  'Atlantic/Azores': 'PT',
  'Atlantic/Madeira': 'PT',
  'Europe/Madrid': 'ES',
  'Atlantic/Canary': 'ES',
  'Europe/London': 'GB',
  'Europe/Dublin': 'IE',
  'Europe/Paris': 'FR',
  'Europe/Berlin': 'DE',
  'Europe/Busingen': 'DE',
  'Europe/Rome': 'IT',
  'Europe/Amsterdam': 'NL',
  'Europe/Brussels': 'BE',
  'Europe/Zurich': 'CH',
  'Europe/Vienna': 'AT',
  'Europe/Stockholm': 'SE',
  'Europe/Oslo': 'NO',
  'Europe/Copenhagen': 'DK',
  'Europe/Helsinki': 'FI',
  'Europe/Warsaw': 'PL',
  'Europe/Prague': 'CZ',
  'Europe/Budapest': 'HU',
  'Europe/Bucharest': 'RO',
  'Europe/Athens': 'GR',
  'Europe/Istanbul': 'TR',
  'Asia/Istanbul': 'TR',
  'Europe/Kyiv': 'UA',
  'Europe/Kiev': 'UA',
  // Asia-Pacific
  'Asia/Tokyo': 'JP',
  'Asia/Seoul': 'KR',
  'Asia/Kolkata': 'IN',
  'Asia/Calcutta': 'IN',
  'Asia/Jakarta': 'ID',
  'Asia/Makassar': 'ID',
  'Asia/Jayapura': 'ID',
  'Asia/Pontianak': 'ID',
  'Asia/Manila': 'PH',
  'Asia/Bangkok': 'TH',
  'Asia/Ho_Chi_Minh': 'VN',
  'Asia/Saigon': 'VN',
  'Asia/Kuala_Lumpur': 'MY',
  'Asia/Kuching': 'MY',
  'Asia/Singapore': 'SG',
  'Asia/Taipei': 'TW',
  'Pacific/Auckland': 'NZ',
  'Pacific/Chatham': 'NZ',
  // Africa & Middle East
  'Africa/Johannesburg': 'ZA',
  'Africa/Lagos': 'NG',
  'Africa/Nairobi': 'KE',
  'Africa/Cairo': 'EG',
  'Asia/Jerusalem': 'IL',
  'Asia/Tel_Aviv': 'IL',
  'Asia/Dubai': 'AE',
  'Asia/Riyadh': 'SA',
};

export interface MarketGeoHint {
  market: string;
  subRegionId?: string | null;
  detectedAt?: number;
}

export interface MarketDetectionEnv {
  languages?: readonly string[];
  timeZone?: string | null;
  appLocale?: 'pt-BR' | 'en-US';
  localGeoHint?: MarketGeoHint | null;
}

export interface MarketDetectionResult {
  market: SupportedMusicMarket;
  source: MarketDetectionSource;
  timeZone: string | null;
}

function isNeutralTimeZone(tz: string): boolean {
  const low = tz.toLowerCase();
  return low === 'utc' || low === 'gmt' || low === 'etc/utc' || low === 'etc/gmt' || low.startsWith('etc/gmt');
}

export function resolveRuntimeTimeZone(explicitTz?: string | null): string | null {
  if (explicitTz !== undefined) {
    const trimmed = (explicitTz || '').trim();
    return trimmed || null;
  }
  try {
    const resolved = typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : '';
    return resolved && resolved.trim() ? resolved.trim() : null;
  } catch {
    return null;
  }
}

export function resolveRuntimeLanguages(explicitLanguages?: readonly string[]): readonly string[] {
  if (explicitLanguages !== undefined) return explicitLanguages;
  if (typeof navigator === 'undefined') return [];
  if (navigator.languages?.length) return navigator.languages;
  return navigator.language ? [navigator.language] : [];
}

function marketFromTimeZone(tz: string | null | undefined): SupportedMusicMarket | null {
  const cleaned = (tz || '').trim();
  if (!cleaned || isNeutralTimeZone(cleaned)) return null;
  if (TIMEZONE_TO_MARKET[cleaned]) return TIMEZONE_TO_MARKET[cleaned];
  if (cleaned.startsWith('America/Argentina/')) return 'AR';
  if (cleaned.startsWith('America/Indiana/') || cleaned.startsWith('America/Kentucky/') || cleaned.startsWith('America/North_Dakota/')) return 'US';
  if (cleaned.startsWith('Australia/')) return 'AU';
  if (cleaned.startsWith('Brazil/')) return 'BR';
  if (cleaned.startsWith('Canada/')) return 'CA';
  if (cleaned.startsWith('Mexico/')) return 'MX';
  if (cleaned.startsWith('US/')) return 'US';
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
 * Detects market and explains which local signal resolved it.
 * Checks timezone BEFORE browser language so users running OS/Chrome in `en-US`
 * outside the United States still get their actual country's music market.
 */
export function detectDefaultMusicMarketDetailed(env?: MarketDetectionEnv): MarketDetectionResult {
  const tz = resolveRuntimeTimeZone(env?.timeZone);

  const hintCode = (env?.localGeoHint?.market || '').trim().toUpperCase();
  if (hintCode && SUPPORTED_SET.has(hintCode) && hintCode !== 'ZZ') {
    return { market: hintCode as SupportedMusicMarket, source: 'local_geo', timeZone: tz };
  }

  const fromTz = marketFromTimeZone(tz);
  if (fromTz) {
    return { market: fromTz, source: 'timezone', timeZone: tz };
  }

  const langs = resolveRuntimeLanguages(env?.languages);
  for (const tag of langs) {
    const m = marketFromLanguageTag(tag);
    if (m) return { market: m, source: 'language', timeZone: tz };
  }

  // If the device explicitly reports a non-neutral timezone we don't map (e.g. a smaller country),
  // prefer Global ('ZZ') over forcing US/BR.
  if (tz && !isNeutralTimeZone(tz)) {
    return { market: 'ZZ', source: 'global_fallback', timeZone: tz };
  }

  if (env?.appLocale === 'pt-BR') return { market: 'BR', source: 'app_locale', timeZone: tz };
  if (env?.appLocale === 'en-US') return { market: 'US', source: 'app_locale', timeZone: tz };
  return { market: 'ZZ', source: 'global_fallback', timeZone: tz };
}

/**
 * Automatically detects the user's regional catalog market without hardcoding 'BR'.
 */
export function detectDefaultMusicMarket(env?: MarketDetectionEnv): SupportedMusicMarket {
  return detectDefaultMusicMarketDetailed(env).market;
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

/**
 * Formats an ISO-3166 alpha-2 market code (or 'ZZ') in the active UI locale using
 * Intl.DisplayNames so all 58+ markets have natural localized labels with zero bloat.
 */
const displayNamesCache = new Map<string, Intl.DisplayNames | null>();

function getRegionDisplayNames(locale: 'pt-BR' | 'en-US'): Intl.DisplayNames | null {
  if (displayNamesCache.has(locale)) return displayNamesCache.get(locale) ?? null;
  try {
    const dn = typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
      ? new Intl.DisplayNames([locale], { type: 'region' })
      : null;
    displayNamesCache.set(locale, dn);
    return dn;
  } catch {
    displayNamesCache.set(locale, null);
    return null;
  }
}

export function formatMusicMarketLabel(
  code: string,
  locale: 'pt-BR' | 'en-US',
  fallbackMap?: Readonly<Record<string, string>>,
): string {
  const upper = (code || '').trim().toUpperCase();
  if (!upper) return 'Global';
  if (upper === 'ZZ') return fallbackMap?.ZZ || 'Global';
  if (fallbackMap?.[upper]) return fallbackMap[upper];
  const dn = getRegionDisplayNames(locale);
  if (dn) {
    try {
      const label = dn.of(upper);
      if (label && label.trim() && label.toUpperCase() !== upper) return label.trim();
    } catch {
      // Fallback below
    }
  }
  return upper;
}

export function listSortedMusicMarkets(
  locale: 'pt-BR' | 'en-US',
  fallbackMap?: Readonly<Record<string, string>>,
  ensureCode?: string,
): string[] {
  const extras = SUPPORTED_MUSIC_MARKETS.filter((c) => c !== 'ZZ');
  const pool: string[] = [...extras];
  const extra = (ensureCode || '').trim().toUpperCase();
  if (extra && extra !== 'ZZ' && /^[A-Z]{2}$/.test(extra) && !pool.includes(extra)) {
    pool.push(extra);
  }
  pool.sort((a, b) =>
    formatMusicMarketLabel(a, locale, fallbackMap).localeCompare(
      formatMusicMarketLabel(b, locale, fallbackMap),
      locale,
    ),
  );
  return ['ZZ', ...pool];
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
