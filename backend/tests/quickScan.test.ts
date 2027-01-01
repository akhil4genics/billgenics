import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { scanReceiptImage, scannedReceiptFromExtraction } from '../src/lib/receipts/quickScan';
import { ProviderError, type DocumentAIProvider, type DocumentExtractionResult } from '../src/lib/receipts/provider';
import { NotFinancialDocumentError, normaliseExtraction } from '../src/lib/receipts/schema';
import { fixture } from './fixtures/documents';
import { renderReceiptPng } from './fixtures/render';

const fakeProvider = (raw: unknown, stopReason: DocumentExtractionResult['stopReason'] = 'complete'): DocumentAIProvider => ({
  name: 'fake',
  modelId: 'fake',
  maxOutputTokens: 4096,
  extract: async () => ({ raw, stopReason, usage: { inputTokens: 1, outputTokens: 1 }, provider: 'fake', modelId: 'fake', promptVersion: 't', latencyMs: 1 }),
});

describe('quick scan (scan page)', () => {
  const aldi = fixture('aldi-cash-rounding');

  it('maps an extraction onto the scan page shape in dollars', async () => {
    const image = await renderReceiptPng(aldi.pages[0]);
    const receipt = await scanReceiptImage(image, fakeProvider(aldi.modelOutput));
    assert.equal(receipt.storeName, 'ALDI STORES');
    assert.equal(receipt.date, '2026-09-19');
    assert.equal(receipt.total, 8.5);
    assert.equal(receipt.tax, 0.77);
    assert.equal(receipt.category, 'grocery');
    assert.equal(receipt.items.length, 2);
    assert.deepEqual(receipt.items[0], { name: 'Laundry Liquid 2L', quantity: 1, unitPrice: 5.99, total: 5.99 });
    assert.equal(receipt.paymentMethod, 'Cash');
  });

  it('leaves unknown fields blank instead of inventing them', () => {
    const extraction = normaliseExtraction(aldi.modelOutput);
    extraction.merchant.name = null;
    extraction.invoice.issueDate = null;
    extraction.totals.gstCents = null;
    const receipt = scannedReceiptFromExtraction(extraction, new Date('2027-01-01T05:00:00Z'));
    assert.equal(receipt.storeName, '');
    assert.equal(receipt.date, '2027-01-01');
    assert.equal(receipt.tax, 0);
  });

  it('rejects a non-financial image and an empty or truncated reply', async () => {
    const image = await renderReceiptPng(aldi.pages[0]);
    await assert.rejects(scanReceiptImage(image, fakeProvider({ isFinancialDocument: false, notDocumentReason: 'a cat' })), NotFinancialDocumentError);
    await assert.rejects(scanReceiptImage(image, fakeProvider(null)), ProviderError);
    await assert.rejects(scanReceiptImage(image, fakeProvider(aldi.modelOutput, 'truncated')), ProviderError);
  });
});
