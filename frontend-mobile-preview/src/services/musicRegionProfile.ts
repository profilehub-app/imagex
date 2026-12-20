/**
 * Pure local-first global region & sub-region profile engine.
 * Zero DOM/Zustand imports so both Vite UI and Node CJS unit tests can run it directly.
 *
 * Key invariants:
 * - Coordinates passed to `resolveRegionFromCoordinates` are converted purely in RAM
 *   into coarse `{ market, subRegionId }` and MUST never be stored or transmitted.
 * - Only the 2-letter ISO market code (`BR`, `JP`, `US`, `ZZ`, ...) ever leaves the device
 *   in anonymous catalog requests.
 * - Regional hints are soft discovery inputs only (`tasteRegionLocked: false`): they never
 *   override or lock out the user's actual listening taste.
 */

import {
  detectDefaultMusicMarketDetailed,
  formatMusicMarketLabel,
  resolveRuntimeTimeZone,
  type MarketDetectionEnv,
  type MarketDetectionSource,
  type MarketGeoHint,
  type SupportedMusicMarket,
} from './musicMarket';

export type SubRegionMode = 'auto' | 'manual' | 'off';

export type SubRegionSource = 'manual' | 'local_geo' | 'timezone' | 'off' | 'unavailable';

export type RegionConfidence = 'high' | 'medium' | 'low';

export interface SubRegionDefinition {
  id: string;
  market: SupportedMusicMarket;
  labelPt: string;
  labelEn: string;
  /** Neutral music-scene descriptors usable as soft cold-start hints later in R2. */
  culturalHints: readonly string[];
}

export interface LocalGeoRegionHint extends MarketGeoHint {
  market: string;
  subRegionId: string | null;
  detectedAt: number;
}

export interface MusicRegionProfile {
  market: string;
  marketLabel: string;
  marketMode: 'auto' | 'manual';
  marketSource: MarketDetectionSource;
  subRegionId: string | null;
  subRegionLabel: string | null;
  subRegionMode: SubRegionMode;
  subRegionSource: SubRegionSource;
  confidence: RegionConfidence;
  subRegionConfidence: RegionConfidence | null;
  hasDistinctSubRegions: boolean;
  culturalHints: readonly string[];
  tasteRegionLocked: false;
}

export const SUB_REGIONS_BY_MARKET: Readonly<Record<string, readonly SubRegionDefinition[]>> = {
  BR: [
    { id: 'BR-N', market: 'BR', labelPt: 'Norte', labelEn: 'North', culturalHints: ['tecnobrega', 'carimbó', 'brega pop', 'amazônia'] },
    { id: 'BR-NE', market: 'BR', labelPt: 'Nordeste', labelEn: 'Northeast', culturalHints: ['forró', 'piseiro', 'axé', 'arrocha', 'mpb nordestina'] },
    { id: 'BR-CO', market: 'BR', labelPt: 'Centro-Oeste', labelEn: 'Central-West', culturalHints: ['sertanejo', 'modão', 'pagode'] },
    { id: 'BR-SE', market: 'BR', labelPt: 'Sudeste', labelEn: 'Southeast', culturalHints: ['funk', 'samba', 'pagode', 'rap nacional', 'mpb'] },
    { id: 'BR-S', market: 'BR', labelPt: 'Sul', labelEn: 'South', culturalHints: ['rock gaúcho', 'música nativista', 'pop sul', 'eletrônica'] },
  ],
  US: [
    { id: 'US-NE', market: 'US', labelPt: 'Nordeste', labelEn: 'Northeast', culturalHints: ['east coast hip-hop', 'indie rock', 'pop'] },
    { id: 'US-MW', market: 'US', labelPt: 'Centro-Oeste', labelEn: 'Midwest', culturalHints: ['midwest rap', 'alt rock', 'house', 'heartland country'] },
    { id: 'US-S', market: 'US', labelPt: 'Sul', labelEn: 'South', culturalHints: ['country', 'southern hip-hop', 'trap', 'r&b', 'blues'] },
    { id: 'US-W', market: 'US', labelPt: 'Oeste', labelEn: 'West', culturalHints: ['west coast hip-hop', 'indie', 'electronic', 'latin pop'] },
  ],
  CA: [
    { id: 'CA-E', market: 'CA', labelPt: 'Leste', labelEn: 'East', culturalHints: ['french canadian', 'indie', 'folk'] },
    { id: 'CA-C', market: 'CA', labelPt: 'Centro', labelEn: 'Central', culturalHints: ['pop', 'hip-hop', 'r&b', 'indie rock'] },
    { id: 'CA-W', market: 'CA', labelPt: 'Oeste', labelEn: 'West', culturalHints: ['indie', 'electronic', 'country'] },
  ],
  MX: [
    { id: 'MX-N', market: 'MX', labelPt: 'Norte', labelEn: 'North', culturalHints: ['norteño', 'corridos tumbados', 'banda'] },
    { id: 'MX-C', market: 'MX', labelPt: 'Centro', labelEn: 'Central', culturalHints: ['pop mexicano', 'rock en español', 'latin alternative'] },
    { id: 'MX-S', market: 'MX', labelPt: 'Sul', labelEn: 'South', culturalHints: ['cumbia', 'regional mexicano', 'tropical'] },
  ],
  AR: [
    { id: 'AR-BA', market: 'AR', labelPt: 'Buenos Aires', labelEn: 'Buenos Aires', culturalHints: ['rock nacional', 'trap argentino', 'tango'] },
    { id: 'AR-INT', market: 'AR', labelPt: 'Interior e Norte', labelEn: 'Interior & North', culturalHints: ['cuarteto', 'cumbia', 'folklore argentino'] },
    { id: 'AR-PAT', market: 'AR', labelPt: 'Patagônia', labelEn: 'Patagonia', culturalHints: ['indie argentino', 'rock', 'folk'] },
  ],
  PT: [
    { id: 'PT-N', market: 'PT', labelPt: 'Norte', labelEn: 'North', culturalHints: ['pop português', 'indie português', 'hip-hop tuga'] },
    { id: 'PT-C', market: 'PT', labelPt: 'Centro', labelEn: 'Central', culturalHints: ['fado', 'hip-hop tuga', 'pop português'] },
    { id: 'PT-S', market: 'PT', labelPt: 'Sul e Ilhas', labelEn: 'South & Islands', culturalHints: ['kizomba', 'afrohouse', 'pop português'] },
  ],
  ES: [
    { id: 'ES-N', market: 'ES', labelPt: 'Norte', labelEn: 'North', culturalHints: ['indie español', 'rock español', 'folk'] },
    { id: 'ES-C', market: 'ES', labelPt: 'Centro', labelEn: 'Central', culturalHints: ['pop español', 'urbano', 'indie español'] },
    { id: 'ES-S', market: 'ES', labelPt: 'Sul / Andaluzia', labelEn: 'South / Andalusia', culturalHints: ['flamenco pop', 'urbano', 'reggaeton'] },
    { id: 'ES-E', market: 'ES', labelPt: 'Catalunha e Levante', labelEn: 'Catalonia & East', culturalHints: ['electronic', 'indie', 'urbano'] },
  ],
  GB: [
    { id: 'GB-ENG', market: 'GB', labelPt: 'Inglaterra', labelEn: 'England', culturalHints: ['uk rap', 'indie rock', 'uk garage', 'pop'] },
    { id: 'GB-SCT', market: 'GB', labelPt: 'Escócia', labelEn: 'Scotland', culturalHints: ['indie rock', 'electronic', 'folk'] },
    { id: 'GB-WLS', market: 'GB', labelPt: 'País de Gales', labelEn: 'Wales', culturalHints: ['rock', 'indie', 'pop'] },
    { id: 'GB-NIR', market: 'GB', labelPt: 'Irlanda do Norte', labelEn: 'Northern Ireland', culturalHints: ['indie', 'electronic', 'folk'] },
  ],
  FR: [
    { id: 'FR-N', market: 'FR', labelPt: 'Norte e Paris', labelEn: 'North & Paris', culturalHints: ['french pop', 'french rap', 'french touch'] },
    { id: 'FR-S', market: 'FR', labelPt: 'Sul', labelEn: 'South', culturalHints: ['french rap', 'afro pop', 'electronic'] },
  ],
  DE: [
    { id: 'DE-N', market: 'DE', labelPt: 'Norte', labelEn: 'North', culturalHints: ['deutschrap', 'indie', 'electronic'] },
    { id: 'DE-E', market: 'DE', labelPt: 'Leste / Berlim', labelEn: 'East / Berlin', culturalHints: ['techno', 'house', 'indie'] },
    { id: 'DE-S', market: 'DE', labelPt: 'Sul', labelEn: 'South', culturalHints: ['deutschpop', 'rock', 'hip-hop'] },
  ],
  IT: [
    { id: 'IT-N', market: 'IT', labelPt: 'Norte', labelEn: 'North', culturalHints: ['italian rap', 'indie italiano', 'electronic'] },
    { id: 'IT-S', market: 'IT', labelPt: 'Centro e Sul', labelEn: 'Central & South', culturalHints: ['italian pop', 'neomelodico', 'rap'] },
  ],
  JP: [
    { id: 'JP-KT', market: 'JP', labelPt: 'Kantō / Tóquio', labelEn: 'Kanto / Tokyo', culturalHints: ['j-pop', 'city pop', 'j-rock', 'anime'] },
    { id: 'JP-KS', market: 'JP', labelPt: 'Kansai / Osaka', labelEn: 'Kansai / Osaka', culturalHints: ['j-rock', 'j-hip-hop', 'indie'] },
  ],
  IN: [
    { id: 'IN-N', market: 'IN', labelPt: 'Norte', labelEn: 'North', culturalHints: ['bollywood', 'punjabi', 'hindi pop'] },
    { id: 'IN-W', market: 'IN', labelPt: 'Oeste', labelEn: 'West', culturalHints: ['bollywood', 'marathi', 'indie india'] },
    { id: 'IN-S', market: 'IN', labelPt: 'Sul', labelEn: 'South', culturalHints: ['tamil', 'telugu', 'malayalam'] },
  ],
  AU: [
    { id: 'AU-E', market: 'AU', labelPt: 'Leste', labelEn: 'East', culturalHints: ['aussie indie', 'electronic', 'pop'] },
    { id: 'AU-S', market: 'AU', labelPt: 'Sul', labelEn: 'South', culturalHints: ['indie rock', 'hip-hop', 'pop'] },
    { id: 'AU-W', market: 'AU', labelPt: 'Oeste', labelEn: 'West', culturalHints: ['indie rock', 'psychedelic', 'electronic'] },
  ],
  CO: [
    { id: 'CO-C', market: 'CO', labelPt: 'Andes e Centro', labelEn: 'Andes & Central', culturalHints: ['pop colombiano', 'rock', 'urbano'] },
    { id: 'CO-CAR', market: 'CO', labelPt: 'Caribe', labelEn: 'Caribbean', culturalHints: ['vallenato', 'champeta', 'salsa', 'reggaeton'] },
    { id: 'CO-ANT', market: 'CO', labelPt: 'Antioquia', labelEn: 'Antioquia', culturalHints: ['reggaeton', 'urbano', 'música popular'] },
  ],
};

const SUB_REGION_BY_ID = new Map<string, SubRegionDefinition>();
for (const defs of Object.values(SUB_REGIONS_BY_MARKET)) {
  for (const def of defs) SUB_REGION_BY_ID.set(def.id, def);
}

/**
 * Timezone -> sub-region mapping with explicit confidence.
 * Heavily shared zones like `America/Sao_Paulo` or `America/New_York` are marked `low`
 * honestly so UI/engine know it is a weak hint rather than a hard truth.
 */
const TIMEZONE_TO_SUBREGION: Readonly<Record<string, { id: string; confidence: RegionConfidence }>> = {
  // Brazil
  'America/Manaus': { id: 'BR-N', confidence: 'medium' },
  'America/Belem': { id: 'BR-N', confidence: 'medium' },
  'America/Porto_Velho': { id: 'BR-N', confidence: 'medium' },
  'America/Rio_Branco': { id: 'BR-N', confidence: 'medium' },
  'America/Santarem': { id: 'BR-N', confidence: 'medium' },
  'America/Boa_Vista': { id: 'BR-N', confidence: 'medium' },
  'America/Eirunepe': { id: 'BR-N', confidence: 'medium' },
  'America/Araguaina': { id: 'BR-N', confidence: 'medium' },
  'Brazil/West': { id: 'BR-N', confidence: 'low' },
  'Brazil/Acre': { id: 'BR-N', confidence: 'medium' },
  'America/Fortaleza': { id: 'BR-NE', confidence: 'medium' },
  'America/Recife': { id: 'BR-NE', confidence: 'medium' },
  'America/Bahia': { id: 'BR-NE', confidence: 'medium' },
  'America/Maceio': { id: 'BR-NE', confidence: 'medium' },
  'America/Noronha': { id: 'BR-NE', confidence: 'medium' },
  'Brazil/DeNoronha': { id: 'BR-NE', confidence: 'medium' },
  'America/Cuiaba': { id: 'BR-CO', confidence: 'medium' },
  'America/Campo_Grande': { id: 'BR-CO', confidence: 'medium' },
  'America/Sao_Paulo': { id: 'BR-SE', confidence: 'low' },
  'Brazil/East': { id: 'BR-SE', confidence: 'low' },
  // United States
  'America/New_York': { id: 'US-NE', confidence: 'low' },
  'America/Chicago': { id: 'US-MW', confidence: 'low' },
  'America/Indiana/Indianapolis': { id: 'US-MW', confidence: 'medium' },
  'America/Detroit': { id: 'US-MW', confidence: 'medium' },
  'America/Menominee': { id: 'US-MW', confidence: 'medium' },
  'America/Kentucky/Louisville': { id: 'US-S', confidence: 'medium' },
  'America/Los_Angeles': { id: 'US-W', confidence: 'medium' },
  'America/Denver': { id: 'US-W', confidence: 'low' },
  'America/Phoenix': { id: 'US-W', confidence: 'medium' },
  'America/Boise': { id: 'US-W', confidence: 'medium' },
  'America/Anchorage': { id: 'US-W', confidence: 'medium' },
  'Pacific/Honolulu': { id: 'US-W', confidence: 'medium' },
  // Canada
  'America/Halifax': { id: 'CA-E', confidence: 'medium' },
  'America/Moncton': { id: 'CA-E', confidence: 'medium' },
  'America/St_Johns': { id: 'CA-E', confidence: 'medium' },
  'America/Montreal': { id: 'CA-E', confidence: 'medium' },
  'America/Toronto': { id: 'CA-C', confidence: 'medium' },
  'America/Winnipeg': { id: 'CA-C', confidence: 'medium' },
  'America/Regina': { id: 'CA-C', confidence: 'medium' },
  'America/Vancouver': { id: 'CA-W', confidence: 'medium' },
  'America/Edmonton': { id: 'CA-W', confidence: 'medium' },
  // Mexico
  'America/Tijuana': { id: 'MX-N', confidence: 'medium' },
  'America/Monterrey': { id: 'MX-N', confidence: 'medium' },
  'America/Hermosillo': { id: 'MX-N', confidence: 'medium' },
  'America/Chihuahua': { id: 'MX-N', confidence: 'medium' },
  'America/Ciudad_Juarez': { id: 'MX-N', confidence: 'medium' },
  'America/Mazatlan': { id: 'MX-N', confidence: 'medium' },
  'America/Mexico_City': { id: 'MX-C', confidence: 'low' },
  'America/Cancun': { id: 'MX-S', confidence: 'medium' },
  'America/Merida': { id: 'MX-S', confidence: 'medium' },
  // Argentina
  'America/Argentina/Buenos_Aires': { id: 'AR-BA', confidence: 'low' },
  'America/Argentina/La_Plata': { id: 'AR-BA', confidence: 'medium' },
  'America/Argentina/Cordoba': { id: 'AR-INT', confidence: 'medium' },
  'America/Argentina/Salta': { id: 'AR-INT', confidence: 'medium' },
  'America/Argentina/Tucuman': { id: 'AR-INT', confidence: 'medium' },
  'America/Argentina/Mendoza': { id: 'AR-INT', confidence: 'medium' },
  'America/Argentina/Ushuaia': { id: 'AR-PAT', confidence: 'medium' },
  'America/Argentina/Rio_Gallegos': { id: 'AR-PAT', confidence: 'medium' },
  // Australia
  'Australia/Sydney': { id: 'AU-E', confidence: 'medium' },
  'Australia/Brisbane': { id: 'AU-E', confidence: 'medium' },
  'Australia/Melbourne': { id: 'AU-E', confidence: 'medium' },
  'Australia/Hobart': { id: 'AU-E', confidence: 'medium' },
  'Australia/Adelaide': { id: 'AU-S', confidence: 'medium' },
  'Australia/Perth': { id: 'AU-W', confidence: 'medium' },
};

interface GeoBox {
  market: SupportedMusicMarket;
  subRegionId: string | null;
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
}

/**
 * Ordered coarse bounding boxes evaluated strictly in RAM for optional local
 * device geolocation refinement. Raw lat/lon are discarded immediately after lookup.
 * Specific sub-regions come before broader country boxes.
 */
const COARSE_GEO_BOXES: readonly GeoBox[] = [
  // Brazil macro-regions (ordered to prevent overlap around borders/capitals)
  { market: 'BR', subRegionId: 'BR-S', minLat: -33.8, maxLat: -22.55, minLon: -57.7, maxLon: -48.0 },
  { market: 'BR', subRegionId: 'BR-NE', minLat: -18.35, maxLat: -1.0, minLon: -46.5, maxLon: -32.3 },
  { market: 'BR', subRegionId: 'BR-CO', minLat: -24.1, maxLat: -9.5, minLon: -61.6, maxLon: -45.9 },
  { market: 'BR', subRegionId: 'BR-N', minLat: -13.7, maxLat: 5.3, minLon: -74.0, maxLon: -45.7 },
  { market: 'BR', subRegionId: 'BR-SE', minLat: -25.35, maxLat: -14.2, minLon: -53.2, maxLon: -39.6 },

  // United States macro-regions (continental + AK/HI)
  { market: 'US', subRegionId: 'US-NE', minLat: 38.8, maxLat: 47.5, minLon: -80.6, maxLon: -66.9 },
  { market: 'US', subRegionId: 'US-S', minLat: 24.4, maxLat: 39.2, minLon: -106.7, maxLon: -75.0 },
  { market: 'US', subRegionId: 'US-MW', minLat: 36.0, maxLat: 49.4, minLon: -104.1, maxLon: -80.5 },
  { market: 'US', subRegionId: 'US-W', minLat: 31.3, maxLat: 49.05, minLon: -124.8, maxLon: -102.0 },
  { market: 'US', subRegionId: 'US-W', minLat: 51.0, maxLat: 71.5, minLon: -179.9, maxLon: -129.9 },
  { market: 'US', subRegionId: 'US-W', minLat: 18.8, maxLat: 22.3, minLon: -160.3, maxLon: -154.7 },

  // Portugal sub-regions
  { market: 'PT', subRegionId: 'PT-N', minLat: 40.6, maxLat: 42.2, minLon: -8.9, maxLon: -6.1 },
  { market: 'PT', subRegionId: 'PT-C', minLat: 38.6, maxLat: 40.6, minLon: -9.55, maxLon: -6.7 },
  { market: 'PT', subRegionId: 'PT-S', minLat: 36.9, maxLat: 38.6, minLon: -9.2, maxLon: -6.9 },
  { market: 'PT', subRegionId: 'PT-S', minLat: 32.3, maxLat: 39.8, minLon: -31.5, maxLon: -16.2 },

  // Spain sub-regions
  { market: 'ES', subRegionId: 'ES-S', minLat: 35.9, maxLat: 38.8, minLon: -7.55, maxLon: -1.6 },
  { market: 'ES', subRegionId: 'ES-E', minLat: 37.8, maxLat: 42.9, minLon: -1.6, maxLon: 4.4 },
  { market: 'ES', subRegionId: 'ES-N', minLat: 41.8, maxLat: 43.9, minLon: -9.35, maxLon: -1.6 },
  { market: 'ES', subRegionId: 'ES-C', minLat: 38.8, maxLat: 41.8, minLon: -7.1, maxLon: -1.2 },

  // UK & Ireland
  { market: 'GB', subRegionId: 'GB-SCT', minLat: 54.6, maxLat: 60.9, minLon: -8.2, maxLon: -0.7 },
  { market: 'GB', subRegionId: 'GB-NIR', minLat: 54.0, maxLat: 55.4, minLon: -8.2, maxLon: -5.4 },
  { market: 'GB', subRegionId: 'GB-WLS', minLat: 51.3, maxLat: 53.45, minLon: -5.4, maxLon: -2.65 },
  { market: 'GB', subRegionId: 'GB-ENG', minLat: 49.9, maxLat: 55.8, minLon: -5.8, maxLon: 1.8 },
  { market: 'IE', subRegionId: null, minLat: 51.4, maxLat: 55.4, minLon: -10.7, maxLon: -5.9 },

  // Major Latin America
  { market: 'MX', subRegionId: 'MX-N', minLat: 23.0, maxLat: 32.75, minLon: -117.2, maxLon: -97.0 },
  { market: 'MX', subRegionId: 'MX-S', minLat: 14.5, maxLat: 21.7, minLon: -94.5, maxLon: -86.6 },
  { market: 'MX', subRegionId: 'MX-C', minLat: 18.0, maxLat: 23.0, minLon: -105.7, maxLon: -94.5 },
  { market: 'CO', subRegionId: 'CO-CAR', minLat: 8.5, maxLat: 12.6, minLon: -77.5, maxLon: -71.0 },
  { market: 'CO', subRegionId: 'CO-ANT', minLat: 5.4, maxLat: 8.5, minLon: -77.0, maxLon: -73.8 },
  { market: 'CO', subRegionId: 'CO-C', minLat: -4.3, maxLat: 8.5, minLon: -79.1, maxLon: -66.8 },
  { market: 'AR', subRegionId: 'AR-PAT', minLat: -55.2, maxLat: -39.0, minLon: -73.6, maxLon: -63.0 },
  { market: 'AR', subRegionId: 'AR-BA', minLat: -39.0, maxLat: -33.2, minLon: -63.4, maxLon: -56.5 },
  { market: 'AR', subRegionId: 'AR-INT', minLat: -39.0, maxLat: -21.7, minLon: -70.6, maxLon: -53.6 },
  { market: 'CL', subRegionId: null, minLat: -55.9, maxLat: -17.5, minLon: -75.7, maxLon: -66.9 },
  { market: 'PE', subRegionId: null, minLat: -18.4, maxLat: 0.0, minLon: -81.4, maxLon: -68.6 },
  { market: 'UY', subRegionId: null, minLat: -35.0, maxLat: -30.0, minLon: -58.5, maxLon: -53.1 },
  { market: 'PY', subRegionId: null, minLat: -27.6, maxLat: -19.2, minLon: -62.7, maxLon: -54.2 },

  // Major Europe (smaller countries checked before FR/DE/IT so capitals do not overlap)
  { market: 'BE', subRegionId: null, minLat: 49.5, maxLat: 51.5, minLon: 2.55, maxLon: 5.55 },
  { market: 'NL', subRegionId: null, minLat: 50.75, maxLat: 53.55, minLon: 3.35, maxLon: 7.25 },
  { market: 'CH', subRegionId: null, minLat: 45.82, maxLat: 47.82, minLon: 5.95, maxLon: 10.5 },
  { market: 'AT', subRegionId: null, minLat: 46.37, maxLat: 49.02, minLon: 9.53, maxLon: 17.16 },
  { market: 'FR', subRegionId: 'FR-S', minLat: 41.3, maxLat: 45.9, minLon: -2.0, maxLon: 9.6 },
  { market: 'FR', subRegionId: 'FR-N', minLat: 45.9, maxLat: 51.2, minLon: -5.2, maxLon: 8.3 },
  { market: 'DE', subRegionId: 'DE-E', minLat: 51.5, maxLat: 53.6, minLon: 11.8, maxLon: 15.1 },
  { market: 'DE', subRegionId: 'DE-S', minLat: 47.2, maxLat: 50.6, minLon: 7.4, maxLon: 13.9 },
  { market: 'DE', subRegionId: 'DE-N', minLat: 50.6, maxLat: 55.1, minLon: 5.8, maxLon: 11.8 },
  { market: 'IT', subRegionId: 'IT-N', minLat: 43.8, maxLat: 47.1, minLon: 6.6, maxLon: 13.9 },
  { market: 'IT', subRegionId: 'IT-S', minLat: 36.6, maxLat: 43.8, minLon: 8.1, maxLon: 18.6 },

  // Major Asia-Pacific & Africa
  { market: 'JP', subRegionId: 'JP-KS', minLat: 33.4, maxLat: 35.8, minLon: 134.1, maxLon: 136.8 },
  { market: 'JP', subRegionId: 'JP-KT', minLat: 30.0, maxLat: 45.6, minLon: 129.0, maxLon: 146.0 },
  { market: 'KR', subRegionId: null, minLat: 33.0, maxLat: 38.7, minLon: 124.5, maxLon: 131.0 },
  { market: 'IN', subRegionId: 'IN-S', minLat: 8.0, maxLat: 19.5, minLon: 74.0, maxLon: 84.8 },
  { market: 'IN', subRegionId: 'IN-W', minLat: 15.6, maxLat: 24.8, minLon: 68.1, maxLon: 75.8 },
  { market: 'IN', subRegionId: 'IN-N', minLat: 19.5, maxLat: 35.8, minLon: 70.0, maxLon: 97.4 },
  { market: 'AU', subRegionId: 'AU-W', minLat: -35.5, maxLat: -13.5, minLon: 112.9, maxLon: 129.0 },
  { market: 'AU', subRegionId: 'AU-S', minLat: -38.1, maxLat: -25.9, minLon: 129.0, maxLon: 141.0 },
  { market: 'AU', subRegionId: 'AU-E', minLat: -43.7, maxLat: -10.5, minLon: 141.0, maxLon: 153.7 },
  { market: 'NZ', subRegionId: null, minLat: -47.4, maxLat: -34.0, minLon: 166.0, maxLon: 179.0 },
  { market: 'ZA', subRegionId: null, minLat: -34.9, maxLat: -22.1, minLon: 16.4, maxLon: 32.9 },
  { market: 'NG', subRegionId: null, minLat: 4.2, maxLat: 13.9, minLon: 2.6, maxLon: 14.7 },
  { market: 'KE', subRegionId: null, minLat: -4.7, maxLat: 5.1, minLon: 33.9, maxLon: 41.9 },
  { market: 'EG', subRegionId: null, minLat: 22.0, maxLat: 31.7, minLon: 24.7, maxLon: 36.9 },

  // Canada (north of US continental box)
  { market: 'CA', subRegionId: 'CA-W', minLat: 49.0, maxLat: 70.0, minLon: -141.0, maxLon: -102.0 },
  { market: 'CA', subRegionId: 'CA-C', minLat: 41.7, maxLat: 70.0, minLon: -102.0, maxLon: -74.0 },
  { market: 'CA', subRegionId: 'CA-E', minLat: 43.3, maxLat: 62.0, minLon: -79.5, maxLon: -52.6 },
];

/**
 * Resolves coarse `{ market, subRegionId }` strictly in memory from device coordinates.
 * Callers MUST discard `latitude`/`longitude` immediately after this call returns.
 */
export function resolveRegionFromCoordinates(
  latitude: number,
  longitude: number,
  nowMs = Date.now(),
): LocalGeoRegionHint | null {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return null;

  // Special disambiguation for São Paulo/RJ/MG vs Sul border around -22.55..-25.35
  // so SP capital (-23.55, -46.63) lands in BR-SE and Curitiba (-25.43, -49.27) lands in BR-S.
  if (latitude >= -25.35 && latitude <= -22.0 && longitude >= -53.2 && longitude <= -44.2) {
    const isSouthPR = latitude <= -24.55 && longitude <= -48.0;
    return {
      market: 'BR',
      subRegionId: isSouthPR ? 'BR-S' : 'BR-SE',
      detectedAt: nowMs,
    };
  }

  for (const box of COARSE_GEO_BOXES) {
    if (
      latitude >= box.minLat &&
      latitude <= box.maxLat &&
      longitude >= box.minLon &&
      longitude <= box.maxLon
    ) {
      return {
        market: box.market,
        subRegionId: box.subRegionId,
        detectedAt: nowMs,
      };
    }
  }
  return null;
}

export function listSubRegionsForMarket(market: string): readonly SubRegionDefinition[] {
  const upper = (market || '').trim().toUpperCase();
  return SUB_REGIONS_BY_MARKET[upper] ?? [];
}

export function formatSubRegionLabel(
  subRegionId: string | null | undefined,
  locale: 'pt-BR' | 'en-US',
): string | null {
  if (!subRegionId) return null;
  const def = SUB_REGION_BY_ID.get(subRegionId.trim().toUpperCase());
  if (!def) return null;
  return locale === 'pt-BR' ? def.labelPt : def.labelEn;
}

export interface ResolveMusicRegionProfileInput {
  locale: 'pt-BR' | 'en-US';
  marketMode?: 'auto' | 'manual';
  savedMarket?: string;
  subRegionMode?: SubRegionMode;
  savedSubRegionId?: string | null;
  localGeoHint?: LocalGeoRegionHint | null;
  env?: Omit<MarketDetectionEnv, 'localGeoHint' | 'appLocale'>;
  fallbackMarketLabels?: Readonly<Record<string, string>>;
}

function marketConfidenceFromSource(source: MarketDetectionSource): RegionConfidence {
  if (source === 'manual' || source === 'local_geo') return 'high';
  if (source === 'timezone' || source === 'language') return 'medium';
  return 'low';
}

export function resolveMusicRegionProfile(
  input: ResolveMusicRegionProfileInput,
): MusicRegionProfile {
  const locale = input.locale;
  const cleanedSaved = (input.savedMarket || '').trim().toUpperCase();
  const isManualMarket = input.marketMode === 'manual' && /^[A-Z]{2}$/.test(cleanedSaved);
  const detected = detectDefaultMusicMarketDetailed({
    ...input.env,
    appLocale: locale,
    localGeoHint: input.localGeoHint ?? null,
  });

  const market = isManualMarket ? cleanedSaved : detected.market;
  const marketMode: 'auto' | 'manual' = isManualMarket ? 'manual' : 'auto';
  const marketSource: MarketDetectionSource = isManualMarket ? 'manual' : detected.source;
  const marketLabel = formatMusicMarketLabel(market, locale, input.fallbackMarketLabels);
  const confidence = marketConfidenceFromSource(marketSource);

  const subDefs = listSubRegionsForMarket(market);
  const hasDistinctSubRegions = subDefs.length > 0;
  const requestedSubMode: SubRegionMode =
    input.subRegionMode === 'manual' || input.subRegionMode === 'off' ? input.subRegionMode : 'auto';

  let subRegionId: string | null = null;
  let subRegionSource: SubRegionSource = 'unavailable';
  let subRegionConfidence: RegionConfidence | null = null;

  if (requestedSubMode === 'off') {
    subRegionSource = 'off';
  } else if (hasDistinctSubRegions) {
    const matchesMarket = (id: string | null | undefined): SubRegionDefinition | null => {
      if (!id) return null;
      const found = SUB_REGION_BY_ID.get(id.trim().toUpperCase());
      return found && found.market === market ? found : null;
    };

    if (requestedSubMode === 'manual') {
      const manualDef = matchesMarket(input.savedSubRegionId);
      if (manualDef) {
        subRegionId = manualDef.id;
        subRegionSource = 'manual';
        subRegionConfidence = 'high';
      }
    }

    if (!subRegionId) {
      const geoDef =
        input.localGeoHint && input.localGeoHint.market.toUpperCase() === market
          ? matchesMarket(input.localGeoHint.subRegionId)
          : null;
      if (geoDef) {
        subRegionId = geoDef.id;
        subRegionSource = 'local_geo';
        subRegionConfidence = 'high';
      } else {
        const tz = resolveRuntimeTimeZone(input.env?.timeZone);
        const tzSub = tz ? TIMEZONE_TO_SUBREGION[tz] : undefined;
        const tzDef = tzSub ? matchesMarket(tzSub.id) : null;
        if (tzDef && tzSub) {
          subRegionId = tzDef.id;
          subRegionSource = 'timezone';
          subRegionConfidence = tzSub.confidence;
        }
      }
    }
  }

  const subDef = subRegionId ? SUB_REGION_BY_ID.get(subRegionId) ?? null : null;
  return {
    market,
    marketLabel,
    marketMode,
    marketSource,
    subRegionId,
    subRegionLabel: subDef ? (locale === 'pt-BR' ? subDef.labelPt : subDef.labelEn) : null,
    subRegionMode: requestedSubMode,
    subRegionSource,
    confidence,
    subRegionConfidence,
    hasDistinctSubRegions,
    culturalHints: subDef ? subDef.culturalHints : [],
    tasteRegionLocked: false,
  };
}

export function buildRegionCacheKey(
  locale: 'pt-BR' | 'en-US',
  profile: Pick<MusicRegionProfile, 'market' | 'subRegionId'>,
): string {
  return `${locale}|${profile.market}|${profile.subRegionId || ''}`;
}

export type LocalGeoRequestResult =
  | { ok: true; hint: LocalGeoRegionHint }
  | { ok: false; reason: 'unsupported' | 'permission_denied' | 'unavailable' | 'unmapped' };

/**
 * Optional, user-initiated device geolocation refinement.
 * Coordinates are processed strictly inside this callback, converted into a coarse
 * region hint (`market` + optional `subRegionId`), and discarded immediately.
 */
export function requestLocalDeviceRegionHint(timeoutMs = 8000): Promise<LocalGeoRequestResult> {
  if (typeof navigator === 'undefined' || !navigator.geolocation) {
    return Promise.resolve({ ok: false, reason: 'unsupported' });
  }
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const hint = resolveRegionFromCoordinates(
          position.coords.latitude,
          position.coords.longitude,
        );
        if (!hint) {
          resolve({ ok: false, reason: 'unmapped' });
          return;
        }
        resolve({ ok: true, hint });
      },
      (error) => {
        if (error && error.code === 1) {
          resolve({ ok: false, reason: 'permission_denied' });
          return;
        }
        resolve({ ok: false, reason: 'unavailable' });
      },
      {
        enableHighAccuracy: false,
        timeout: timeoutMs,
        maximumAge: 6 * 60 * 60 * 1000,
      },
    );
  });
}
