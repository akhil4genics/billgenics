/**
 * Synchronous scan for the /bills/scan page: one Nova Lite call, mapped onto the shape that page
 * already reviews and edits. No document record, validation pass or duplicate check — the user
 * confirms every field before anything is saved. The asynchronous engine lives in pipeline.ts.
 */
import { EBillCategory, EExpenseCategory, EXPENSE_TO_BILL_CATEGORY } from '../../shared/types';
import { categoriseDocument } from './categories';
import { getPipelineDeps } from './deps';
import { matchMerchant } from './merchants';
import { preprocessDocument } from './preprocess';
import type { DocumentAIProvider } from './provider';
import { ProviderError } from './provider';
import { normaliseExtraction, type Extraction } from './schema';

const SCAN_TIMEOUT_MS = 25_000;

export interface ScannedReceipt {
  storeName: string;
  storeABN?: string;
  storeAddress?: string;
  date: string;
  category: EBillCategory;
  items: { name: string; quantity: number; unitPrice: number; total: number }[];
  subtotal: number;
  tax: number;
  total: number;
  paymentMethod?: string;
}

/** Unknown values become empty / zero here because the scan page is an editable form, not a record. */
export function scannedReceiptFromExtraction(extraction: Extraction, today = new Date()): ScannedReceipt {
  const { merchant, totals } = extraction;
  const totalCents = totals.totalIncludingGstCents ?? totals.amountDueCents ?? totals.amountPaidCents ?? 0;
  const gstCents = totals.gstCents ?? 0;
  // Same precedence as the document engine, minus the per-user merchant preference.
  const { category } = categoriseDocument({
    merchant: matchMerchant(merchant.name, merchant.legalName),
    modelCategory: extraction.category,
    documentType: extraction.documentType,
    text: [merchant.name, extraction.summary, ...extraction.items.slice(0, 40).map((item) => item.description)].filter(Boolean).join(' '),
  });
  const address = [merchant.address, merchant.suburb, merchant.state, merchant.postcode].filter(Boolean).join(', ');

  return {
    storeName: merchant.name ?? '',
    storeABN: merchant.abn ?? undefined,
    storeAddress: address || undefined,
    date: extraction.invoice.issueDate ?? today.toISOString().slice(0, 10),
    category: EXPENSE_TO_BILL_CATEGORY[category ?? EExpenseCategory.OTHER],
    items: extraction.items
      .filter((item) => item.description && item.totalCents !== null)
      .map((item) => {
        const quantity = item.quantity && item.quantity > 0 ? item.quantity : 1;
        return {
          name: item.description!,
          quantity,
          unitPrice: (item.unitPriceCents ?? Math.round(item.totalCents! / quantity)) / 100,
          total: item.totalCents! / 100,
        };
      }),
    subtotal: (totals.subtotalExcludingGstCents ?? totalCents - gstCents) / 100,
    tax: gstCents / 100,
    total: totalCents / 100,
    paymentMethod: extraction.payment.paymentMethod ?? undefined,
  };
}

export async function scanReceiptImage(
  buffer: Buffer,
  provider: DocumentAIProvider = getPipelineDeps().provider
): Promise<ScannedReceipt> {
  const { config } = getPipelineDeps();
  const prepared = await preprocessDocument(buffer, { maxFileSizeBytes: config.maxFileSizeBytes, maxPages: config.maxPages });
  // API Gateway gives up at 30 s; answer with a clean error before that instead of hanging the page.
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProviderError('The model took too long to respond', 'SCAN_TIMEOUT', true)), SCAN_TIMEOUT_MS);
  });
  const result = await Promise.race([
    provider.extract({ parts: prepared.parts, strategy: prepared.strategy, pageCount: prepared.pageCount }),
    timeout,
  ]).finally(() => clearTimeout(timer));
  if (result.raw === null || result.stopReason !== 'complete') {
    throw new ProviderError('The model returned no usable result', 'EMPTY_RESULT', true);
  }
  return scannedReceiptFromExtraction(normaliseExtraction(result.raw));
}
