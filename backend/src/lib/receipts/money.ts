/** Money and date primitives. All amounts are integer cents; nothing here uses floats for storage. */

/**
 * Convert a printed amount to integer cents.
 * Accepts numbers (12.5), strings ("$1,234.50", "12.50CR", "(3.00)", "-3.00").
 * Returns null for anything that is not unambiguously an amount — never guesses.
 */
export function toCents(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) > 1e9) return null;
    return roundHalfAwayFromZero(value * 100);
  }
  if (typeof value !== 'string') return null;

  let text = value.trim();
  if (!text) return null;
  let negative = false;
  if (/^\(.*\)$/.test(text)) {
    negative = true;
    text = text.slice(1, -1);
  }
  if (/\d\s*CR\.?$/i.test(text)) {
    negative = true;
    text = text.replace(/\s*CR\.?$/i, '');
  }
  text = text.replace(/^(AUD|A\$|AU\$)/i, '').replace(/[$,\s]/g, '');
  if (text.startsWith('-')) {
    negative = !negative;
    text = text.slice(1);
  } else if (text.endsWith('-')) {
    negative = true;
    text = text.slice(0, -1);
  }
  if (!/^\d+(\.\d{1,4})?$/.test(text)) return null;
  const cents = roundHalfAwayFromZero(parseFloat(text) * 100);
  return negative ? -cents : cents;
}

/** Rounds .5 away from zero and absorbs binary float noise (1.005 * 100 = 100.49999…). */
export function roundHalfAwayFromZero(value: number): number {
  const sign = value < 0 ? -1 : 1;
  return sign * Math.round(Math.abs(value) + 1e-7);
}

export function centsToDollars(cents: number): number {
  return cents / 100;
}

export function formatCents(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return '—';
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

/** GST component of a fully taxable GST-inclusive amount (1/11th). */
export function gstFromInclusive(inclusiveCents: number): number {
  return roundHalfAwayFromZero(inclusiveCents / 11);
}

/** GST payable on a fully taxable GST-exclusive amount (10%). */
export function gstFromExclusive(exclusiveCents: number): number {
  return roundHalfAwayFromZero(exclusiveCents / 10);
}

/** Australian cash rounding to the nearest 5 cents. */
export function cashRound(cents: number): number {
  return roundHalfAwayFromZero(cents / 5) * 5;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function buildDate(year: number, month: number, day: number): string | null {
  if (year < 1990 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Normalise a date to ISO YYYY-MM-DD. Numeric dates are read as Australian
 * DD/MM/YYYY; a value that is only valid as MM/DD (e.g. 12/25/2026) is accepted
 * as such because the evidence rules out day-first. Invalid → null.
 */
export function parseAustralianDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;

  const iso = ISO_DATE.exec(text.slice(0, 10));
  if (iso) return buildDate(+iso[1], +iso[2], +iso[3]);

  const numeric = /^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2}|\d{4})$/.exec(text);
  if (numeric) {
    const a = +numeric[1];
    const b = +numeric[2];
    const year = numeric[3].length === 2 ? 2000 + +numeric[3] : +numeric[3];
    return buildDate(year, b, a) ?? (b > 12 ? buildDate(year, a, b) : null);
  }

  const named = /^(\d{1,2})(?:st|nd|rd|th)?[\s-]+([A-Za-z]{3,9})\.?,?[\s-]+(\d{2}|\d{4})$/.exec(text);
  if (named) {
    const month = MONTHS.indexOf(named[2].slice(0, 3).toLowerCase()) + 1;
    const year = named[3].length === 2 ? 2000 + +named[3] : +named[3];
    return month ? buildDate(year, month, +named[1]) : null;
  }
  return null;
}

/** Whole days from a to b (ISO dates), b - a. */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** Normalise a time to HH:MM (24h). */
export function parseTime(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2})[:.](\d{2})(?::\d{2})?\s*(am|pm)?$/i.exec(value.trim());
  if (!match) return null;
  let hour = +match[1];
  const minute = +match[2];
  const meridiem = match[3]?.toLowerCase();
  if (meridiem === 'pm' && hour < 12) hour += 12;
  if (meridiem === 'am' && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}
