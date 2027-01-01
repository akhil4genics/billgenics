/**
 * Australian Business Number / Company Number checksum validation.
 * A valid checksum only means the number is well-formed — it says nothing
 * about whether the business is active or registered for GST.
 */

const ABN_WEIGHTS = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];
const ACN_WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 1];

export function normaliseAbn(value: string | null | undefined): string | null {
  if (!value) return null;
  const digits = value.replace(/[\s\-.]/g, '');
  return /^\d+$/.test(digits) ? digits : null;
}

/** Official ATO algorithm: subtract 1 from the first digit, weighted sum must be divisible by 89. */
export function isValidAbn(value: string | null | undefined): boolean {
  const digits = normaliseAbn(value);
  if (!digits || digits.length !== 11) return false;
  const sum = digits
    .split('')
    .map(Number)
    .reduce((total, digit, i) => total + (i === 0 ? digit - 1 : digit) * ABN_WEIGHTS[i], 0);
  return sum % 89 === 0;
}

/** ASIC algorithm: weighted sum of the first 8 digits, check digit is (10 - sum % 10) % 10. */
export function isValidAcn(value: string | null | undefined): boolean {
  const digits = normaliseAbn(value);
  if (!digits || digits.length !== 9) return false;
  const numbers = digits.split('').map(Number);
  const sum = ACN_WEIGHTS.reduce((total, weight, i) => total + weight * numbers[i], 0);
  return (10 - (sum % 10)) % 10 === numbers[8];
}

export function formatAbn(value: string | null | undefined): string | null {
  const digits = normaliseAbn(value);
  if (!digits || digits.length !== 11) return value ?? null;
  return `${digits.slice(0, 2)} ${digits.slice(2, 5)} ${digits.slice(5, 8)} ${digits.slice(8)}`;
}
