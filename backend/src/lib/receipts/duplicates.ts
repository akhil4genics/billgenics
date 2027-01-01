/** Duplicate detection primitives. Pure functions; the pipeline does the database lookups. */
import { createHash } from 'crypto';
import type { Extraction } from './schema';

export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export interface Fingerprints {
  /** Seller identity + invoice/receipt number + total. Present only when a document number exists. */
  strict: string | null;
  /** Seller identity + date + total. Matches the same purchase captured in a different file. */
  loose: string | null;
  /** Order-independent hash of the line items. */
  items: string | null;
  time: string | null;
  documentNumber: string | null;
}

export function computeFingerprints(extraction: Extraction, merchantKey: string | null): Fingerprints {
  const seller = extraction.merchant.abn || merchantKey;
  const total = extraction.totals.totalIncludingGstCents ?? extraction.totals.amountDueCents;
  const documentNumber =
    (extraction.invoice.invoiceNumber || extraction.invoice.receiptNumber)?.replace(/[^a-z0-9]/gi, '').toLowerCase() || null;
  const date = extraction.invoice.issueDate;

  const lines = extraction.items
    .filter((item) => item.totalCents !== null)
    .map((item) => `${item.normalisedDescription ?? ''}|${item.totalCents}`)
    .sort();

  return {
    strict: seller && documentNumber && total !== null ? sha256(`strict|${seller}|${documentNumber}|${total}`) : null,
    loose: merchantKey && date && total !== null ? sha256(`loose|${merchantKey}|${date}|${total}`) : null,
    items: lines.length > 0 ? sha256(lines.join('\n')) : null,
    time: extraction.invoice.purchaseTime,
    documentNumber,
  };
}

export type DuplicateKind = 'confirmed' | 'possible';

export interface DuplicateVerdict {
  kind: DuplicateKind;
  reason: 'identical_file' | 'same_document_number' | 'same_purchase' | 'same_merchant_date_total';
}

/**
 * Compare a new document against one earlier document that shares a fingerprint.
 * "confirmed" needs positive identity (same number, or same items at the same
 * time); anything weaker is only "possible" so two genuine same-day purchases
 * of the same amount are never merged or discarded automatically.
 */
export function compareFingerprints(current: Fingerprints, earlier: Fingerprints): DuplicateVerdict | null {
  if (current.strict && current.strict === earlier.strict) {
    return { kind: 'confirmed', reason: 'same_document_number' };
  }
  if (!current.loose || current.loose !== earlier.loose) return null;

  // Same seller, date and total. Contradicting identifiers mean two separate purchases.
  if (current.documentNumber && earlier.documentNumber && current.documentNumber !== earlier.documentNumber) return null;
  if (current.time && earlier.time && current.time !== earlier.time) return null;

  const sameItems = !!current.items && current.items === earlier.items;
  const sameTime = !!current.time && current.time === earlier.time;
  if (sameItems && sameTime) return { kind: 'confirmed', reason: 'same_purchase' };
  return { kind: 'possible', reason: 'same_merchant_date_total' };
}
