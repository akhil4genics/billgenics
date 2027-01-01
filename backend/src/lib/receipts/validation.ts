/**
 * Deterministic validation of an extraction against Australian GST and
 * invoicing arithmetic. The model never does the final sums: everything here
 * is integer-cent arithmetic on the values it transcribed.
 *
 * "Printed" means read off the document; "expected" means calculated here.
 * The two are reported separately and never overwrite each other.
 */
import { isValidAbn, isValidAcn } from './abn';
import { daysBetween, formatCents, gstFromExclusive, gstFromInclusive } from './money';
import type { Extraction } from './schema';
import { checkElectricity } from './utility';

export interface ValidationIssue {
  code: string;
  message: string;
  field?: string;
}

export type GstBasis = 'line_items' | 'fully_taxable' | 'no_gst' | 'undetermined';

export interface TaxInvoiceIndicators {
  /** Which ATO threshold the total falls under. */
  band: 'under_82_50' | 'standard' | 'over_1000' | 'unknown';
  present: string[];
  missing: string[];
  /** true/false only for the listed indicators; null when a tax invoice is not required or the total is unknown. */
  indicatorsComplete: boolean | null;
  disclaimer: string;
}

export interface ValidationResult {
  status: 'passed' | 'needs_review';
  itemsReconciled: boolean | null;
  totalsReconciled: boolean | null;
  gstReconciled: boolean | null;
  balanceReconciled: boolean | null;
  abnFormatValid: boolean | null;
  printedGstCents: number | null;
  expectedGstCents: number | null;
  gstBasis: GstBasis;
  taxInvoice: TaxInvoiceIndicators;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  requiresReview: boolean;
}

export interface ValidationOptions {
  today?: Date;
  /** Allowed difference on sums of printed amounts (covers 5c cash rounding, which is at most 2c). */
  toleranceCents?: number;
  /** Extra GST tolerance per taxable line, for invoices that round GST line by line. */
  gstPerLineToleranceCents?: number;
  maxGstToleranceCents?: number;
  /** Non-fatal preprocessing notes (LOW_RESOLUTION …). */
  notes?: string[];
  /** Set once a person has checked the document: model-reported legibility warnings stop forcing review. */
  userReviewed?: boolean;
}

const TAX_INVOICE_DISCLAIMER =
  'Indicative check of the information ATO guidance expects on a tax invoice. Not a legal or tax compliance determination.';

/** Codes a second, targeted model pass could plausibly fix by re-reading the document. */
export const CORRECTABLE_CODES = new Set([
  'ITEMS_TOTAL_MISMATCH',
  'TOTALS_MISMATCH',
  'GST_MISMATCH',
  'GST_EXCEEDS_MAXIMUM',
  'ABN_INVALID',
  'DATE_IN_FUTURE',
  'BILLING_PERIOD_INVALID',
]);

const abs = Math.abs;

/** Every sum reachable by adding any subset of the optional adjustments to base. */
function withAdjustments(base: number, adjustments: number[]): number[] {
  let sums = [base];
  for (const adjustment of adjustments) {
    if (adjustment === 0) continue;
    sums = sums.concat(sums.map((sum) => sum + adjustment));
  }
  return sums;
}

function matchesAny(candidates: number[], targets: number[], tolerance: number): boolean {
  return candidates.some((candidate) => targets.some((target) => abs(candidate - target) <= tolerance));
}

export function validateExtraction(extraction: Extraction, options: ValidationOptions = {}): ValidationResult {
  const tolerance = options.toleranceCents ?? 2;
  const perLine = options.gstPerLineToleranceCents ?? 0.5;
  const maxGstTolerance = options.maxGstToleranceCents ?? 10;
  const today = options.today ?? new Date();

  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const { totals, items, invoice, merchant } = extraction;

  // Some documents (and some extractions) carry the only total in "amount due".
  const total = totals.totalIncludingGstCents ?? totals.amountDueCents;
  const subtotal = totals.subtotalExcludingGstCents;
  const gst = totals.gstCents;
  const discount = totals.discountCents !== null ? -abs(totals.discountCents) : 0;
  const surcharge = totals.surchargeCents ?? 0;
  const rounding = totals.roundingCents ?? 0;
  const isBill = extraction.documentType === 'utility_bill' || extraction.documentType === 'statement' || extraction.documentType === 'rates_notice';

  /* ── Required fields ─────────────────────────────────────────────────── */
  if (!merchant.name) errors.push({ code: 'MISSING_MERCHANT', message: 'Merchant name could not be read', field: 'merchant.name' });
  if (!invoice.issueDate) errors.push({ code: 'MISSING_DATE', message: 'Document date could not be read', field: 'invoice.issueDate' });
  if (total === null) {
    errors.push({ code: 'MISSING_TOTAL', message: 'Total amount could not be read', field: 'totals.totalIncludingGstCents' });
  }

  /* ── Line items vs totals ────────────────────────────────────────────── */
  let itemsReconciled: boolean | null = null;
  const pricedItems = items.filter((item) => item.totalCents !== null);
  if (items.length > 0 && pricedItems.length < items.length) {
    warnings.push({ code: 'ITEM_AMOUNT_MISSING', message: `${items.length - pricedItems.length} line item(s) have no readable amount`, field: 'items' });
  } else if (pricedItems.length > 0) {
    const itemsSum = pricedItems.reduce((sum, item) => sum + item.totalCents!, 0);
    const targets = [total, subtotal, isBill ? totals.amountDueCents : null].filter((v): v is number => v !== null);
    if (targets.length > 0) {
      // Discounts/surcharges/rounding may or may not already be itemised, and
      // line prices may be GST-exclusive, so each is an optional adjustment.
      const candidates = withAdjustments(itemsSum, [discount, surcharge, rounding, gst ?? 0, totals.previousBalanceCents ?? 0]);
      itemsReconciled = matchesAny(candidates, targets, tolerance);
      if (!itemsReconciled) {
        const issue = {
          code: 'ITEMS_TOTAL_MISMATCH',
          message: `Line items add up to ${formatCents(itemsSum)}, which does not reconcile with the ${total !== null ? `total ${formatCents(total)}` : `subtotal ${formatCents(subtotal)}`}`,
          field: 'items',
        };
        // Utility bills itemise in ways (credits, adjustments, carried balances) that rarely sum cleanly.
        (isBill ? warnings : errors).push(issue);
      }
    }
  }

  for (const [index, item] of items.entries()) {
    if (item.quantity === null || item.unitPriceCents === null || item.totalCents === null) continue;
    const expected = item.quantity * item.unitPriceCents;
    const candidates = withAdjustments(expected, [item.discountCents !== null ? -abs(item.discountCents) : 0]);
    // Unit prices are stored in whole cents; fuel and weighed goods are priced to a fraction of a cent.
    if (!matchesAny(candidates, [item.totalCents], 1 + Math.ceil(abs(item.quantity) * 0.5))) {
      warnings.push({
        code: 'LINE_ARITHMETIC',
        message: `Line ${index + 1} "${item.description ?? ''}": quantity × unit price is ${formatCents(Math.round(expected))} but the line total is ${formatCents(item.totalCents)}`,
        field: `items.${index}`,
      });
    }
  }

  if (itemsReconciled === false) {
    const seen = new Map<string, number>();
    for (const item of pricedItems) {
      const key = `${item.normalisedDescription}|${item.totalCents}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    const repeated = [...seen.values()].filter((count) => count > 1).length;
    if (repeated > 0) {
      warnings.push({ code: 'POSSIBLE_DUPLICATE_LINES', message: `${repeated} line item(s) appear more than once and the items do not reconcile — a line may have been read twice`, field: 'items' });
    }
  }

  /* ── Subtotal + GST vs total ─────────────────────────────────────────── */
  let totalsReconciled: boolean | null = null;
  if (total !== null && subtotal !== null) {
    const adjustments = [discount, surcharge, rounding];
    // Receipts often print a GST-inclusive "subtotal", so subtotal ≈ total is also consistent.
    const candidates = [...withAdjustments(subtotal + (gst ?? 0), adjustments), ...withAdjustments(subtotal, adjustments)];
    totalsReconciled = matchesAny(candidates, [total], tolerance);
    if (!totalsReconciled) {
      errors.push({
        code: 'TOTALS_MISMATCH',
        message: `Subtotal ${formatCents(subtotal)}${gst !== null ? ` and GST ${formatCents(gst)}` : ''} do not reconcile with the total ${formatCents(total)}`,
        field: 'totals',
      });
    }
  } else if (total !== null && itemsReconciled !== null) {
    totalsReconciled = itemsReconciled;
  }

  /* ── GST ─────────────────────────────────────────────────────────────── */
  let gstReconciled: boolean | null = null;
  let expectedGstCents: number | null = null;
  let gstBasis: GstBasis = 'undetermined';

  const treatmentsKnown = pricedItems.length > 0 && pricedItems.length === items.length && items.every((item) => item.gstTreatment !== 'unknown');
  if (treatmentsKnown) {
    // Mixed baskets: GST applies to the taxable lines only, never to the whole total.
    const taxable = items.filter((item) => item.gstTreatment === 'taxable');
    const taxableSum = taxable.reduce((sum, item) => sum + item.totalCents!, 0);
    gstBasis = taxable.length === 0 ? 'no_gst' : 'line_items';
    expectedGstCents = extraction.pricesIncludeGst === false ? gstFromExclusive(taxableSum) : gstFromInclusive(taxableSum);
    if (gst !== null) {
      const gstTolerance = Math.min(maxGstTolerance, tolerance + Math.ceil(taxable.length * perLine));
      // A card surcharge on a taxable sale carries GST too; accept either reading.
      const candidates = [expectedGstCents, expectedGstCents + gstFromInclusive(surcharge)];
      if (extraction.pricesIncludeGst === null) candidates.push(gstFromExclusive(taxableSum));
      gstReconciled = matchesAny(candidates, [gst], gstTolerance);
      if (!gstReconciled) {
        errors.push({
          code: 'GST_MISMATCH',
          message: `Printed GST ${formatCents(gst)} differs from the ${formatCents(expectedGstCents)} expected from the taxable line items`,
          field: 'totals.gstCents',
        });
      }
    }
  } else if (gst !== null && total !== null) {
    // Without per-line treatment we cannot know the taxable share. Two things are still certain:
    // GST can never exceed 1/11 of the total, and GST equal to 1/11 means the sale was fully taxable.
    const ceiling = gstFromInclusive(abs(total));
    const gstTolerance = Math.min(maxGstTolerance, tolerance + Math.ceil(items.length * perLine));
    if (abs(gst) > ceiling + gstTolerance) {
      gstReconciled = false;
      errors.push({
        code: 'GST_EXCEEDS_MAXIMUM',
        message: `Printed GST ${formatCents(gst)} is more than one-eleventh of the total ${formatCents(total)}`,
        field: 'totals.gstCents',
      });
    } else if (abs(abs(gst) - ceiling) <= gstTolerance) {
      gstReconciled = true;
      gstBasis = 'fully_taxable';
      expectedGstCents = total < 0 ? -ceiling : ceiling;
    } else if (gst === 0) {
      gstBasis = 'no_gst';
    }
    // Otherwise: a mixed sale we cannot verify. gstReconciled stays null — unknown, not wrong.
  }

  /* ── Amount due / balances ───────────────────────────────────────────── */
  let balanceReconciled: boolean | null = null;
  const due = totals.amountDueCents;
  if (due !== null && totals.totalIncludingGstCents !== null) {
    const paid = totals.amountPaidCents !== null ? -abs(totals.amountPaidCents) : 0;
    const candidates = withAdjustments(totals.totalIncludingGstCents, [totals.previousBalanceCents ?? 0, paid, rounding]);
    if (extraction.payment.paymentStatus === 'paid') candidates.push(0);
    balanceReconciled = matchesAny(candidates, [due], tolerance);
    if (!balanceReconciled) {
      warnings.push({
        code: 'BALANCE_MISMATCH',
        message: `Amount due ${formatCents(due)} does not follow from the total, previous balance and payments shown`,
        field: 'totals.amountDueCents',
      });
    }
  }
  if (extraction.payment.paymentStatus === 'paid' && totals.amountPaidCents !== null && total !== null) {
    if (!matchesAny(withAdjustments(total, [surcharge, rounding]), [totals.amountPaidCents], tolerance)) {
      warnings.push({ code: 'PAID_AMOUNT_DIFFERS', message: `Amount paid ${formatCents(totals.amountPaidCents)} differs from the total ${formatCents(total)}`, field: 'totals.amountPaidCents' });
    }
  }

  /* ── Identifiers, dates, currency ────────────────────────────────────── */
  let abnFormatValid: boolean | null = null;
  if (merchant.abn) {
    abnFormatValid = isValidAbn(merchant.abn);
    if (!abnFormatValid) {
      errors.push({ code: 'ABN_INVALID', message: 'The ABN read from the document fails the ABN checksum — it was probably misread', field: 'merchant.abn' });
    }
  }
  if (merchant.acn && !isValidAcn(merchant.acn)) {
    warnings.push({ code: 'ACN_INVALID', message: 'The ACN read from the document fails the ACN checksum', field: 'merchant.acn' });
  }

  const todayIso = today.toISOString().slice(0, 10);
  if (invoice.issueDate) {
    const ahead = daysBetween(todayIso, invoice.issueDate);
    // One day of slack: Lambda runs in UTC, documents are dated in Australian time.
    if (ahead > 1) errors.push({ code: 'DATE_IN_FUTURE', message: `Document date ${invoice.issueDate} is in the future`, field: 'invoice.issueDate' });
    else if (ahead < -3653) warnings.push({ code: 'DATE_VERY_OLD', message: `Document date ${invoice.issueDate} is more than 10 years ago`, field: 'invoice.issueDate' });
  }
  if (invoice.issueDate && invoice.dueDate && daysBetween(invoice.issueDate, invoice.dueDate) < 0) {
    warnings.push({ code: 'DUE_BEFORE_ISSUE', message: 'Due date is earlier than the issue date', field: 'invoice.dueDate' });
  }
  if (invoice.billingPeriodStart && invoice.billingPeriodEnd && daysBetween(invoice.billingPeriodStart, invoice.billingPeriodEnd) < 0) {
    errors.push({ code: 'BILLING_PERIOD_INVALID', message: 'Billing period ends before it starts', field: 'invoice.billingPeriodStart' });
  }

  if (extraction.currency && extraction.currency !== 'AUD') {
    warnings.push({ code: 'FOREIGN_CURRENCY', message: `Document currency is ${extraction.currency}; amounts are not converted and GST checks may not apply`, field: 'currency' });
  } else if (!extraction.currency) {
    warnings.push({ code: 'CURRENCY_UNCONFIRMED', message: 'The document does not state its currency; AUD is not assumed', field: 'currency' });
  }
  if (total !== null && total < 0 && extraction.documentType !== 'credit_note' && extraction.payment.paymentStatus !== 'refunded') {
    warnings.push({ code: 'NEGATIVE_TOTAL', message: 'Total is negative but the document is not marked as a credit note or refund', field: 'totals.totalIncludingGstCents' });
  }

  /* ── Legibility and document-specific checks ─────────────────────────── */
  const legibility = extraction.warnings.filter((warning) => /unreadable|illegible|faded|cut off|unclear|obscured|blurr/i.test(warning));
  for (const warning of extraction.warnings) warnings.push({ code: 'MODEL_WARNING', message: warning });
  for (const note of options.notes ?? []) {
    if (note === 'LOW_RESOLUTION') warnings.push({ code: 'LOW_RESOLUTION', message: 'The image is low resolution; small print may have been misread' });
  }
  for (const message of checkElectricity(extraction)) warnings.push({ code: 'UTILITY_INCONSISTENT', message, field: 'electricity' });

  /* ── Review decision ─────────────────────────────────────────────────── */
  // Review is driven by evidence — failed checks, missing fields, illegible areas —
  // never by a model-reported confidence score.
  // An illegible area matters when it could hide a figure. Once the line items add up
  // to the total, the amounts are corroborated and the note stays a warning.
  const corroborated = itemsReconciled === true && totalsReconciled !== false;
  const unverifiable = pricedItems.length > 0 && itemsReconciled === null && total !== null;
  const lowResolution = (options.notes ?? []).includes('LOW_RESOLUTION');
  const requiresReview =
    errors.length > 0 || (!options.userReviewed && (unverifiable || ((legibility.length > 0 || lowResolution) && !corroborated)));

  return {
    status: requiresReview ? 'needs_review' : 'passed',
    itemsReconciled,
    totalsReconciled,
    gstReconciled,
    balanceReconciled,
    abnFormatValid,
    printedGstCents: gst,
    expectedGstCents,
    gstBasis,
    taxInvoice: assessTaxInvoiceIndicators(extraction),
    errors,
    warnings,
    requiresReview,
  };
}

/**
 * Which of the details ATO guidance lists for a tax invoice appear on the document.
 * Sales under $82.50 (GST-inclusive) do not need a tax invoice; $1,000 or more
 * also needs the buyer's identity or ABN.
 */
export function assessTaxInvoiceIndicators(extraction: Extraction): TaxInvoiceIndicators {
  const total = extraction.totals.totalIncludingGstCents ?? extraction.totals.amountDueCents;
  const band: TaxInvoiceIndicators['band'] = total === null ? 'unknown' : abs(total) < 8250 ? 'under_82_50' : abs(total) >= 100_000 ? 'over_1000' : 'standard';

  const checks: [string, boolean][] = [
    ['Document identified as a tax invoice', extraction.statesTaxInvoice === true || extraction.documentType === 'tax_invoice'],
    ["Seller's identity", !!extraction.merchant.name],
    ["Seller's ABN", !!extraction.merchant.abn && isValidAbn(extraction.merchant.abn)],
    ['Date of issue', !!extraction.invoice.issueDate],
    ['Description of items sold, with quantity and price', extraction.items.some((item) => !!item.description && item.totalCents !== null)],
    ['GST amount, or a statement that the total includes GST', extraction.totals.gstCents !== null || extraction.pricesIncludeGst === true],
    ['Extent to which each sale includes GST', extraction.items.length > 0 && extraction.items.every((item) => item.gstTreatment !== 'unknown') || (extraction.totals.gstCents !== null && extraction.totals.gstCents !== 0)],
  ];
  if (band === 'over_1000') checks.push(["Buyer's identity or ABN", !!extraction.buyer.name || !!extraction.buyer.abn]);

  const present = checks.filter(([, ok]) => ok).map(([label]) => label);
  const missing = checks.filter(([, ok]) => !ok).map(([label]) => label);
  return {
    band,
    present,
    missing,
    indicatorsComplete: band === 'unknown' || band === 'under_82_50' ? null : missing.length === 0,
    disclaimer: TAX_INVOICE_DISCLAIMER,
  };
}
