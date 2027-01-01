/** Product identity helpers for price comparison. Two lines are only comparable when these keys are equal. */

export interface PackSize {
  amount: number;
  unit: 'g' | 'ml' | 'each';
}

const UNIT_FACTORS: Record<string, { unit: PackSize['unit']; factor: number }> = {
  kg: { unit: 'g', factor: 1000 },
  g: { unit: 'g', factor: 1 },
  gm: { unit: 'g', factor: 1 },
  l: { unit: 'ml', factor: 1000 },
  lt: { unit: 'ml', factor: 1000 },
  ltr: { unit: 'ml', factor: 1000 },
  ml: { unit: 'ml', factor: 1 },
  pk: { unit: 'each', factor: 1 },
  pack: { unit: 'each', factor: 1 },
  ea: { unit: 'each', factor: 1 },
};

/** Reads a pack size out of a description: "MILK FULL CREAM 2L" → 2000 ml, "EGGS 12PK" → 12 each, "6x375ml" → 2250 ml. */
export function parsePackSize(description: string | null | undefined): PackSize | null {
  if (!description) return null;
  const text = description.toLowerCase();
  const match = /(?:(\d+)\s*x\s*)?(\d+(?:\.\d+)?)\s*(kg|gm|g|ltr|lt|l|ml|pk|pack|ea)\b/.exec(text);
  if (!match) return null;
  const { unit, factor } = UNIT_FACTORS[match[3]];
  const amount = parseFloat(match[2]) * factor * (match[1] ? parseInt(match[1], 10) : 1);
  return amount > 0 ? { amount: Math.round(amount * 1000) / 1000, unit } : null;
}

export function normaliseProductName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9.\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Identity for price tracking: merchant + product code (or name) + pack size + selling unit.
 * A different pack size or unit yields a different key, so a 1L and a 2L milk are never compared.
 */
export function productKey(merchantKey: string, item: { name: string; productCode?: string | null; unit?: string | null }): string {
  const size = parsePackSize(item.name);
  const identity = item.productCode ? `code:${item.productCode.toLowerCase()}` : `name:${normaliseProductName(item.name)}`;
  return [merchantKey, identity, size ? `${size.amount}${size.unit}` : 'nosize', (item.unit ?? 'each').toLowerCase()].join('|');
}
