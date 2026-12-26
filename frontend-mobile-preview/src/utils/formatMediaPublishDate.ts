import type { Language } from '../types';

export type MediaPublishDatePrecision = 'exact' | 'day' | 'approx_relative';

export interface FormattedMediaPublishDate {
  short: string;
  long: string;
  relative: string | null;
  isRelative: boolean;
  precision: MediaPublishDatePrecision;
}

const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60 * MS_PER_SECOND;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const DAYS_PER_WEEK = 7;
const DAYS_PER_MONTH = 30;
const DAYS_PER_YEAR = 365;

const INVALID_RAW_TOKENS = new Set(['0', 'null', 'undefined', 'nan', 'invalid date', '-', '—']);
const CALENDAR_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i;

const EN_RELATIVE_RE = /^(\d+)\s*(s|sec|second|m|min|minute|h|hr|hour|d|day|w|wk|week|mo|month|y|yr|year)s?\s+ago$/i;
const PT_RELATIVE_AGO_RE = /^(?:atualizad[ao]\s+)?h[áa]\s+(\d+)\s+(segundo|minuto|hora|dia|semana|m[eê]s|meses|ano)s?$/i;
const PT_RELATIVE_TRAILING_RE = /^(\d+)\s+(segundo|minuto|hora|dia|semana|m[eê]s|meses|ano)s?\s+atr[áa]s$/i;

const PRECISION_RANK: Record<MediaPublishDatePrecision, number> = {
  approx_relative: 1,
  day: 2,
  exact: 3,
};

/**
 * Parse a date-only YYYY-MM-DD string at local noon (12:00:00) so timezone offsets
 * like UTC-3 (America/Sao_Paulo) never shift the displayed calendar day backward by 1.
 */
export function parseSafeCalendarDate(raw: string | null | undefined): Date | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim();
  const match = cleaned.match(CALENDAR_DAY_RE);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(year, month - 1, day, 12, 0, 0, 0);
  if (
    !Number.isFinite(date.getTime()) ||
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }
  return date;
}

function parseRelativeText(
  raw: string
): { count: number; unit: Intl.RelativeTimeFormatUnit } | null {
  const lower = raw.toLowerCase();
  if (lower === 'today' || lower === 'hoje') {
    return { count: 0, unit: 'day' };
  }
  if (lower === 'yesterday' || lower === 'ontem') {
    return { count: 1, unit: 'day' };
  }
  const enMatch = raw.match(EN_RELATIVE_RE);
  if (enMatch) {
    const count = Number(enMatch[1]);
    if (!Number.isSafeInteger(count) || count < 0) return null;
    const tok = enMatch[2].toLowerCase();
    const unit: Intl.RelativeTimeFormatUnit =
      tok === 's' || tok === 'sec' || tok === 'second'
        ? 'second'
        : tok === 'm' || tok === 'min' || tok === 'minute'
          ? 'minute'
          : tok === 'h' || tok === 'hr' || tok === 'hour'
            ? 'hour'
            : tok === 'd' || tok === 'day'
              ? 'day'
              : tok === 'w' || tok === 'wk' || tok === 'week'
                ? 'week'
                : tok === 'mo' || tok === 'month'
                  ? 'month'
                  : 'year';
    return { count, unit };
  }
  const ptMatch = raw.match(PT_RELATIVE_AGO_RE) || raw.match(PT_RELATIVE_TRAILING_RE);
  if (ptMatch) {
    const count = Number(ptMatch[1]);
    if (!Number.isSafeInteger(count) || count < 0) return null;
    const tok = ptMatch[2].toLowerCase();
    const unit: Intl.RelativeTimeFormatUnit =
      tok.startsWith('seg')
        ? 'second'
        : tok.startsWith('min')
          ? 'minute'
          : tok.startsWith('hor')
            ? 'hour'
            : tok.startsWith('dia')
              ? 'day'
              : tok.startsWith('sem')
                ? 'week'
                : tok.startsWith('an')
                  ? 'year'
                  : 'month';
    return { count, unit };
  }
  return null;
}

function localCalendarDayUtcMs(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

function formatRelativeFromDate(
  date: Date,
  now: Date,
  language: Language,
  precision: MediaPublishDatePrecision
): string {
  const rtf = new Intl.RelativeTimeFormat(language, { numeric: 'auto' });
  const dayDiff = Math.floor((localCalendarDayUtcMs(now) - localCalendarDayUtcMs(date)) / MS_PER_DAY);
  if (dayDiff <= 0) {
    if (precision === 'exact') {
      const diffMs = Math.max(0, now.getTime() - date.getTime());
      const seconds = Math.floor(diffMs / MS_PER_SECOND);
      if (seconds < 60) return rtf.format(-seconds, 'second');
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return rtf.format(-minutes, 'minute');
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return rtf.format(-hours, 'hour');
    }
    return rtf.format(0, 'day');
  }
  if (precision === 'exact' && dayDiff === 1) {
    const diffMs = now.getTime() - date.getTime();
    if (diffMs >= 0 && diffMs < MS_PER_DAY) {
      const hours = Math.floor(diffMs / MS_PER_HOUR);
      if (hours >= 1) return rtf.format(-hours, 'hour');
    }
  }
  if (dayDiff < DAYS_PER_WEEK) return rtf.format(-dayDiff, 'day');
  if (dayDiff < DAYS_PER_MONTH) return rtf.format(-Math.floor(dayDiff / DAYS_PER_WEEK), 'week');
  if (dayDiff < DAYS_PER_YEAR) return rtf.format(-Math.floor(dayDiff / DAYS_PER_MONTH), 'month');
  return rtf.format(-Math.floor(dayDiff / DAYS_PER_YEAR), 'year');
}

function formatAbsolute(date: Date, language: Language): { short: string; long: string } {
  const short = new Intl.DateTimeFormat(language, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(date);
  const long = new Intl.DateTimeFormat(language, {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(date);
  return { short, long };
}

function parseIsoDatetime(raw: string): { date: Date; isNaive: boolean } | null {
  const match = raw.match(ISO_DATETIME_RE);
  if (!match) return null;
  const datePart = match[1];
  const timePart = `${match[2]}:${match[3] || '00'}`;
  const tzRaw = match[4];
  if (!tzRaw) {
    const calendarDate = parseSafeCalendarDate(datePart);
    return calendarDate ? { date: calendarDate, isNaive: true } : null;
  }
  let tzNorm = tzRaw.toUpperCase();
  if (tzNorm !== 'Z' && !tzNorm.includes(':')) {
    tzNorm = `${tzNorm.slice(0, 3)}:${tzNorm.slice(3)}`;
  }
  const parsed = new Date(`${datePart}T${timePart}${tzNorm}`);
  if (!Number.isFinite(parsed.getTime())) return null;
  return { date: parsed, isNaive: false };
}

/**
 * Format any source publication date string cleanly across 4 deterministic branches:
 *  1. Calendar day `YYYY-MM-DD` (parsed at local noon — zero -1 day shift in UTC-3)
 *  2. Full ISO-8601 timestamp (formatted in local timezone)
 *  3. Relative label localized via Intl.RelativeTimeFormat (`isRelative: true`)
 *  4. Invalid / "0" / "null" / unrecognized text -> `null`
 */
export function formatMediaPublishDate(
  raw: string | null | undefined,
  language: Language,
  options: { now?: Date } = {}
): FormattedMediaPublishDate | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned || INVALID_RAW_TOKENS.has(cleaned.toLowerCase())) return null;

  const now = options.now && Number.isFinite(options.now.getTime()) ? options.now : new Date();

  // Branch 1: YYYY-MM-DD calendar day at local noon
  const calendarDate = parseSafeCalendarDate(cleaned);
  if (calendarDate) {
    if (localCalendarDayUtcMs(calendarDate) > localCalendarDayUtcMs(now) + MS_PER_DAY) {
      return null;
    }
    const { short, long } = formatAbsolute(calendarDate, language);
    const relative = formatRelativeFromDate(calendarDate, now, language, 'day');
    return {
      short,
      long,
      relative,
      isRelative: false,
      precision: 'day',
    };
  }

  // Branch 2: Full ISO-8601 datetime (with or without timezone)
  const isoParsed = parseIsoDatetime(cleaned);
  if (isoParsed) {
    if (isoParsed.date.getTime() > now.getTime() + MS_PER_DAY) {
      return null;
    }
    const precision: MediaPublishDatePrecision = isoParsed.isNaive ? 'day' : 'exact';
    const { short, long } = formatAbsolute(isoParsed.date, language);
    const relative = formatRelativeFromDate(isoParsed.date, now, language, precision);
    return {
      short,
      long,
      relative,
      isRelative: false,
      precision,
    };
  }

  // Branch 3: Relative text (localized cleanly, never echoed raw)
  const relParsed = parseRelativeText(cleaned);
  if (relParsed) {
    const rtf = new Intl.RelativeTimeFormat(language, { numeric: 'auto' });
    const localized = rtf.format(-relParsed.count, relParsed.unit);
    return {
      short: localized,
      long: localized,
      relative: localized,
      isRelative: true,
      precision: 'approx_relative',
    };
  }

  // Branch 4: Invalid / unrecognized -> null
  return null;
}

/**
 * Pick the highest-precision valid formatted date between two candidates
 * (`exact` > `day` > `approx_relative`), breaking ties in favor of `primaryRaw`.
 */
export function selectPreferredPublishDate(
  primaryRaw: string | null | undefined,
  secondaryRaw: string | null | undefined,
  language: Language,
  options: { now?: Date } = {}
): FormattedMediaPublishDate | null {
  const primary = formatMediaPublishDate(primaryRaw, language, options);
  const secondary = formatMediaPublishDate(secondaryRaw, language, options);
  if (primary && secondary) {
    return PRECISION_RANK[secondary.precision] > PRECISION_RANK[primary.precision]
      ? secondary
      : primary;
  }
  return primary ?? secondary ?? null;
}
