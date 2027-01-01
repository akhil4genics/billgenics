import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import type { SQSEvent } from 'aws-lambda';
import Bill, { EBillStatus, EEntryMethod } from '../src/models/Bill';
import MerchantProfile from '../src/models/MerchantProfile';
import ReceiptDocument, { EDocumentStatus } from '../src/models/ReceiptDocument';
import ReceiptUsage from '../src/models/ReceiptUsage';
import { setPipelineDepsForTests } from '../src/lib/receipts/deps';
import { processDocument, reserveQuota, type PipelineDeps } from '../src/lib/receipts/pipeline';
import { PROMPT_VERSION } from '../src/lib/receipts/prompt';
import { ProviderError } from '../src/lib/receipts/provider';
import { SCHEMA_VERSION } from '../src/lib/receipts/schema';
import { documentKey } from '../src/lib/receipts/storage';
import { usagePeriod } from '../src/lib/receipts/config';
import { process as worker } from '../src/worker';
import { FIXTURES, fixture, type DocumentFixture } from './fixtures/documents';
import { buildFixtureFile } from './fixtures/build';
import { MemoryStorage, MockProvider, USER_A, USER_B, resetDatabase, startDatabase, stopDatabase, testConfig } from './helpers';

let storage: MemoryStorage;
let provider: MockProvider;
let deps: PipelineDeps;

async function upload(userId: string, bytes: Buffer, extension = 'png'): Promise<string> {
  const id = new mongoose.Types.ObjectId();
  const key = documentKey(userId, id.toString(), extension);
  storage.files.set(key, bytes);
  await ReceiptDocument.create({ _id: id, userId, source: { key }, timeline: [{ status: EDocumentStatus.UPLOADED, at: new Date() }] });
  return id.toString();
}

async function uploadFixture(userId: string, f: DocumentFixture): Promise<string> {
  const file = await buildFixtureFile(f);
  return upload(userId, file.bytes, file.extension);
}

const load = (id: string) => ReceiptDocument.findById(id).lean().then((doc) => doc!);
const throttled = () => new ProviderError('Bedrock transient error: ThrottlingException', 'AI_TRANSIENT_ERROR', true);

before(startDatabase);
after(stopDatabase);
beforeEach(async () => {
  await resetDatabase();
  storage = new MemoryStorage();
  provider = new MockProvider([{ raw: fixture('woolworths-grocery').modelOutput }]);
  deps = { storage, provider, config: testConfig() };
});

describe('pipeline: Australian document fixtures', () => {
  it('processes every fixture to its expected state and saves verified ones as bills', async () => {
    for (const f of FIXTURES) {
      provider.setReplies(f.flawedOutput ? [{ raw: f.flawedOutput }, { raw: f.modelOutput }] : [{ raw: f.modelOutput }]);
      const id = await uploadFixture(USER_A, f);
      const result = await processDocument(id, deps);
      const doc = await load(id);

      assert.equal(result.outcome, 'processed', f.id);
      assert.equal(doc.status, f.expectedStatus, `${f.id}: ${JSON.stringify(doc.validation?.errors ?? doc.failure)}`);
      assert.equal(doc.current!.merchant.name, f.truth.merchantName, f.id); // printed name preserved
      assert.equal(doc.enrichment!.merchantKey, f.truth.merchantKey, f.id);
      assert.equal(doc.current!.totals.totalIncludingGstCents, f.truth.totalCents, f.id);
      assert.equal(doc.current!.category, f.truth.category, f.id);

      const bill = await Bill.findOne({ receiptDocumentId: id }).lean();
      if (f.expectedStatus === 'COMPLETED') {
        assert.ok(bill, `${f.id} should have a bill`);
        assert.equal(bill.total, f.truth.totalCents / 100, f.id);
        assert.equal(bill.tax, (f.truth.gstCents ?? 0) / 100, f.id);
        assert.equal(bill.entryMethod, EEntryMethod.SCAN);
        assert.equal(bill.expenseCategory, f.truth.category);
        assert.equal(String(doc.billId), String(bill._id));
      } else {
        assert.equal(bill, null, `${f.id} must not be saved as a bill without review`);
      }
    }
    assert.equal(await Bill.countDocuments({ userId: USER_A }), FIXTURES.filter((f) => f.expectedStatus === 'COMPLETED').length);
  });

  it('chooses the cheapest input per document type', async () => {
    const strategies: Record<string, string> = {};
    for (const id of ['woolworths-grocery', 'costco-multipage']) {
      provider.setReplies([{ raw: fixture(id).modelOutput }]);
      const docId = await uploadFixture(USER_A, fixture(id));
      await processDocument(docId, deps);
      strategies[id] = (await load(docId)).source.strategy!;
      // Digital PDFs go as text only: no image tokens are paid for.
      if (id === 'costco-multipage') assert.deepEqual(provider.calls[0].parts.map((p) => p.type), ['text']);
    }
    assert.deepEqual(strategies, { 'woolworths-grocery': 'image', 'costco-multipage': 'pdf_text' });
  });

  it('stores electricity metrics for utility comparison', async () => {
    provider.setReplies([{ raw: fixture('electricity-solar').modelOutput }]);
    const id = await uploadFixture(USER_A, fixture('electricity-solar'));
    await processDocument(id, deps);
    const doc = await load(id);
    assert.deepEqual([doc.enrichment!.electricity!.billingDays, doc.enrichment!.electricity!.averageDailyKwh], [92, 11.41]);
    assert.equal(doc.current!.electricity!.usageRates[0].rateCentsPerKwh, 35.2);
  });
});

describe('pipeline: lifecycle and tracking', () => {
  it('records every state transition and the AI provenance', async () => {
    const id = await uploadFixture(USER_A, fixture('woolworths-grocery'));
    await processDocument(id, deps);
    const doc = await load(id);

    assert.deepEqual(doc.timeline.map((entry) => entry.status), ['UPLOADED', 'PREPROCESSING', 'EXTRACTING', 'VALIDATING', 'COMPLETED']);
    assert.deepEqual(
      [doc.ai.provider, doc.ai.modelId, doc.ai.promptVersion, doc.ai.schemaVersion, doc.ai.calls, doc.ai.inputTokens, doc.ai.outputTokens],
      ['mock', 'amazon.nova-lite-v1:0', PROMPT_VERSION, SCHEMA_VERSION, 1, 2000, 500]
    );
    assert.equal(doc.ai.estimatedCostUsd, 0.00024); // 2000 × $0.06/M + 500 × $0.24/M
    assert.deepEqual([doc.attempts, doc.failure, doc.lockExpiresAt], [1, null, null]);
    assert.ok(doc.source.sha256!.length === 64 && doc.processingMs! >= 0 && doc.completedAt);

    const usage = await ReceiptUsage.findOne({ userId: USER_A }).lean();
    assert.deepEqual([usage!.period, usage!.documents, usage!.aiCalls, usage!.inputTokens, usage!.outputTokens], [usagePeriod(), 1, 1, 2000, 500]);
  });

  it('is idempotent under redelivery and concurrent delivery', async () => {
    const id = await uploadFixture(USER_A, fixture('woolworths-grocery'));
    const outcomes = await Promise.all([processDocument(id, deps), processDocument(id, deps), processDocument(id, deps)]);
    assert.equal(outcomes.filter((o) => o.outcome === 'processed').length, 1);

    assert.equal((await processDocument(id, deps)).outcome, 'skipped'); // SQS redelivery after success
    assert.equal(provider.calls.length, 1);
    assert.equal(await Bill.countDocuments({ receiptDocumentId: id }), 1);
    assert.equal((await ReceiptUsage.findOne({ userId: USER_A }).lean())!.documents, 1);
  });

  it('takes over a document whose worker died, but not one with a live lock', async () => {
    const id = await uploadFixture(USER_A, fixture('woolworths-grocery'));
    await ReceiptDocument.updateOne({ _id: id }, { status: EDocumentStatus.EXTRACTING, lockExpiresAt: new Date(Date.now() + 60_000) });
    assert.equal((await processDocument(id, deps)).outcome, 'retry');
    assert.equal(provider.calls.length, 0);

    await ReceiptDocument.updateOne({ _id: id }, { lockExpiresAt: new Date(Date.now() - 1000) });
    assert.equal((await processDocument(id, deps)).status, EDocumentStatus.COMPLETED);
  });

  it('ignores a message for a document that was deleted while queued', async () => {
    assert.deepEqual(await processDocument(new mongoose.Types.ObjectId().toString(), deps), { outcome: 'skipped' });
  });
});

describe('pipeline: failures and retries', () => {
  it('retries transient failures through the queue, then succeeds', async () => {
    provider.setReplies([{ error: throttled() }, { raw: fixture('woolworths-grocery').modelOutput }]);
    const id = await uploadFixture(USER_A, fixture('woolworths-grocery'));

    assert.deepEqual(await processDocument(id, deps, { receiveCount: 1 }), { outcome: 'retry', status: EDocumentStatus.QUEUED });
    let doc = await load(id);
    assert.deepEqual([doc.status, doc.failure!.code, doc.failure!.retryable, doc.lockExpiresAt], ['QUEUED', 'AI_TRANSIENT_ERROR', true, null]);

    assert.equal((await processDocument(id, deps, { receiveCount: 2 })).status, EDocumentStatus.COMPLETED);
    doc = await load(id);
    assert.deepEqual([doc.attempts, doc.failure], [2, null]);
    assert.equal((await ReceiptUsage.findOne({ userId: USER_A }).lean())!.documents, 1); // quota taken once, not per attempt
  });

  it('stops after the configured number of attempts and leaves the document retryable by the user', async () => {
    provider.setReplies([{ error: throttled() }]);
    const id = await uploadFixture(USER_A, fixture('woolworths-grocery'));
    assert.equal((await processDocument(id, deps, { receiveCount: 1 })).outcome, 'retry');
    assert.equal((await processDocument(id, deps, { receiveCount: 2 })).outcome, 'retry');
    assert.deepEqual(await processDocument(id, deps, { receiveCount: 3 }), { outcome: 'processed', status: EDocumentStatus.FAILED });
    const doc = await load(id);
    assert.deepEqual([doc.failure!.code, doc.failure!.retryable], ['RETRIES_EXHAUSTED', true]);
    assert.equal(provider.calls.length, 3);
  });

  it('never calls the model for a permanently invalid file', async () => {
    const cases: [Buffer, string, string][] = [
      [Buffer.from('MZ not a document at all'.padEnd(128)), 'png', 'UNSUPPORTED_FILE_TYPE'],
      [Buffer.from('%PDF-1.4 broken'.padEnd(128)), 'pdf', 'CORRUPT_FILE'],
    ];
    for (const [bytes, extension, code] of cases) {
      const id = await upload(USER_A, bytes, extension);
      assert.equal((await processDocument(id, deps)).status, EDocumentStatus.FAILED);
      const doc = await load(id);
      assert.deepEqual([doc.failure!.code, doc.failure!.retryable], [code, false]);
      assert.equal((await processDocument(id, deps)).outcome, 'skipped'); // redelivery does not try again
    }
    assert.equal(provider.calls.length, 0);
    assert.equal(await ReceiptUsage.countDocuments({}), 0); // rejected files do not consume quota
  });

  it('fails cleanly when the file is missing or over the size limit', async () => {
    const missing = await upload(USER_A, Buffer.from('x'));
    storage.files.clear();
    await processDocument(missing, deps);
    assert.equal((await load(missing)).failure!.code, 'FILE_NOT_FOUND');

    const file = await buildFixtureFile(fixture('woolworths-grocery'));
    const big = await upload(USER_A, file.bytes);
    await processDocument(big, { ...deps, config: testConfig({ maxFileSizeBytes: 1000 }) });
    const doc = await load(big);
    assert.equal(doc.failure!.code, 'FILE_TOO_LARGE');
    assert.equal(storage.files.has(doc.source.key), false); // oversized upload is removed
  });

  it('retries a truncated response once with a larger budget and never saves a partial result', async () => {
    provider.setReplies([{ stopReason: 'truncated', raw: null }, { raw: fixture('costco-multipage').modelOutput }]);
    const ok = await uploadFixture(USER_A, fixture('costco-multipage'));
    assert.equal((await processDocument(ok, deps)).status, EDocumentStatus.COMPLETED);
    assert.deepEqual([provider.calls[1].maxOutputTokens, provider.calls[1].compact], [8192, true]);
    assert.equal((await load(ok)).ai.calls, 2);

    provider.setReplies([{ stopReason: 'truncated', raw: { items: [{ description: 'partial' }] } }]);
    const bad = await uploadFixture(USER_A, fixture('bunnings-tax-invoice'));
    assert.equal((await processDocument(bad, deps)).status, EDocumentStatus.FAILED);
    const doc = await load(bad);
    assert.equal(doc.failure!.code, 'AI_OUTPUT_TRUNCATED');
    assert.equal(doc.extraction, null);
    assert.equal(provider.calls.length, 2);
    assert.equal(await Bill.countDocuments({ receiptDocumentId: bad }), 0);
  });

  it('recovers from one invalid JSON response and gives up after two', async () => {
    provider.setReplies([{ raw: null }, { raw: fixture('ampol-fuel').modelOutput }]);
    const ok = await uploadFixture(USER_A, fixture('ampol-fuel'));
    assert.equal((await processDocument(ok, deps)).status, EDocumentStatus.COMPLETED);

    provider.setReplies([{ raw: 'plain text, not an object' }]);
    const bad = await uploadFixture(USER_A, fixture('coles-mixed-gst'));
    assert.equal((await processDocument(bad, deps)).status, EDocumentStatus.FAILED);
    const doc = await load(bad);
    assert.deepEqual([doc.failure!.code, doc.failure!.retryable, doc.ai.calls], ['AI_INVALID_OUTPUT', true, 2]);
  });

  it('rejects non-financial uploads and refused responses', async () => {
    provider.setReplies([{ raw: { isFinancialDocument: false, notFinancialReason: 'A holiday photo' } }]);
    const photo = await uploadFixture(USER_A, fixture('woolworths-grocery'));
    await processDocument(photo, deps);
    assert.deepEqual([(await load(photo)).failure!.code, (await load(photo)).failure!.retryable], ['NOT_A_FINANCIAL_DOCUMENT', false]);

    provider.setReplies([{ stopReason: 'refused' }]);
    const refused = await uploadFixture(USER_A, fixture('coles-mixed-gst'));
    await processDocument(refused, deps);
    assert.equal((await load(refused)).failure!.code, 'AI_REFUSED');
  });

  it('surfaces configuration errors without retry loops', async () => {
    provider.setReplies([{ error: new ProviderError('Bedrock access denied', 'AI_ACCESS_DENIED', false) }]);
    const id = await uploadFixture(USER_A, fixture('woolworths-grocery'));
    assert.deepEqual(await processDocument(id, deps), { outcome: 'processed', status: EDocumentStatus.FAILED });
    assert.equal((await load(id)).failure!.code, 'AI_ACCESS_DENIED');
    assert.equal(provider.calls.length, 1);

    const off = await uploadFixture(USER_A, fixture('coles-mixed-gst'));
    await processDocument(off, { ...deps, config: testConfig({ enabled: false }) });
    assert.equal((await load(off)).failure!.code, 'RECEIPT_AI_DISABLED');
    assert.equal(provider.calls.length, 1);
  });

  it('uses the fallback provider only when it is explicitly enabled', async () => {
    const fallback = new MockProvider([{ raw: fixture('woolworths-grocery').modelOutput }]);
    provider.setReplies([{ raw: null }]);

    const disabled = await uploadFixture(USER_A, fixture('woolworths-grocery'));
    await processDocument(disabled, { ...deps, fallbackProvider: fallback });
    assert.equal((await load(disabled)).status, EDocumentStatus.FAILED);
    assert.equal(fallback.calls.length, 0);

    provider.setReplies([{ raw: null }]);
    const enabled = await uploadFixture(USER_A, fixture('coles-mixed-gst'));
    fallback.setReplies([{ raw: fixture('coles-mixed-gst').modelOutput }]);
    await processDocument(enabled, { ...deps, fallbackProvider: fallback, config: testConfig({ fallbackEnabled: true }) });
    assert.equal((await load(enabled)).status, EDocumentStatus.COMPLETED);
    assert.equal(fallback.calls.length, 1);
  });
});

describe('pipeline: correction loop', () => {
  it('makes one targeted correction call when validation fails, and accepts it only if it helps', async () => {
    const f = fixture('crumpled-receipt');
    provider.setReplies([{ raw: f.flawedOutput }, { raw: f.modelOutput }]);
    const id = await uploadFixture(USER_A, f);
    await processDocument(id, deps);
    const doc = await load(id);

    assert.deepEqual([doc.status, doc.ai.calls, doc.ai.correctionAttempts], ['COMPLETED', 2, 1]);
    assert.equal(doc.current!.items[0].totalCents, 2495);
    assert.ok(provider.calls[1].correction!.issues[0].includes('Line items add up to $44.40'));
    assert.deepEqual(provider.calls[1].correction!.previous, f.flawedOutput); // the model sees its own earlier answer, in its own format
  });

  it('keeps the first reading and asks for review when the correction does not help', async () => {
    const f = fixture('crumpled-receipt');
    provider.setReplies([{ raw: f.flawedOutput }]);
    const id = await uploadFixture(USER_A, f);
    await processDocument(id, deps);
    const doc = await load(id);
    assert.deepEqual([doc.status, doc.ai.calls, doc.validation!.itemsReconciled], ['NEEDS_REVIEW', 2, false]);
    assert.equal(doc.current!.requiresReview, true);
    assert.equal(await Bill.countDocuments({}), 0); // unreliable figures are never saved as verified
  });

  it('does not spend a second call when correction is disabled or the document is valid', async () => {
    provider.setReplies([{ raw: fixture('crumpled-receipt').flawedOutput }]);
    const id = await uploadFixture(USER_A, fixture('crumpled-receipt'));
    await processDocument(id, { ...deps, config: testConfig({ maxCorrectionAttempts: 0 }) });
    assert.equal(provider.calls.length, 1);
    assert.equal((await load(id)).status, EDocumentStatus.NEEDS_REVIEW);
  });
});

describe('pipeline: duplicates', () => {
  it('detects an identical file without paying for extraction', async () => {
    const file = await buildFixtureFile(fixture('woolworths-grocery'));
    const first = await upload(USER_A, file.bytes);
    await processDocument(first, deps);
    const second = await upload(USER_A, Buffer.from(file.bytes));
    await processDocument(second, deps);

    const doc = await load(second);
    assert.equal(doc.status, EDocumentStatus.DUPLICATE);
    assert.deepEqual([doc.duplicate!.kind, doc.duplicate!.reason, String(doc.duplicate!.ofDocumentId)], ['confirmed', 'identical_file', first]);
    assert.equal(String(doc.duplicate!.ofBillId), String((await load(first)).billId));
    assert.equal(provider.calls.length, 1);
    assert.equal(await Bill.countDocuments({}), 1);
    assert.ok(storage.files.has(doc.source.key)); // duplicates are flagged, never auto-deleted
  });

  it('recognises the same receipt photographed again, and a PDF plus a photo of one invoice', async () => {
    const photoA = await uploadFixture(USER_A, fixture('woolworths-grocery'));
    await processDocument(photoA, deps);
    const photoB = await uploadFixture(USER_A, fixture('duplicate-receipt'));
    await processDocument(photoB, deps);
    assert.deepEqual([(await load(photoB)).status, (await load(photoB)).duplicate!.reason], ['DUPLICATE', 'same_document_number']);
    assert.equal(provider.calls.length, 2); // different bytes, so it had to be read

    provider.setReplies([{ raw: fixture('bunnings-tax-invoice').modelOutput }]);
    const pdf = await uploadFixture(USER_A, fixture('bunnings-tax-invoice'));
    await processDocument(pdf, deps);
    const photo = await uploadFixture(USER_A, { ...fixture('bunnings-tax-invoice'), format: 'image' });
    await processDocument(photo, deps);
    assert.equal((await load(photo)).status, EDocumentStatus.DUPLICATE);
    assert.equal(await Bill.countDocuments({}), 2);
  });

  it('only suspects a match against a manually entered bill and sends it to review', async () => {
    await Bill.create({ userId: USER_A, storeName: 'Woolworths Example Town', date: new Date('2026-11-14T03:00:00Z'), total: 18.6, entryMethod: EEntryMethod.MANUAL });
    const id = await uploadFixture(USER_A, fixture('woolworths-grocery'));
    await processDocument(id, deps);
    const doc = await load(id);
    assert.deepEqual([doc.status, doc.duplicate!.kind, doc.duplicate!.reason], ['NEEDS_REVIEW', 'possible', 'matches_existing_bill']);
    assert.equal(await Bill.countDocuments({}), 1);
  });

  it('does not treat separate purchases or another user\'s documents as duplicates', async () => {
    const file = await buildFixtureFile(fixture('woolworths-grocery'));
    const mine = await upload(USER_A, file.bytes);
    await processDocument(mine, deps);
    const theirs = await upload(USER_B, Buffer.from(file.bytes));
    await processDocument(theirs, deps);
    assert.equal((await load(theirs)).status, EDocumentStatus.COMPLETED);

    const nextDay = structuredClone(fixture('woolworths-grocery').modelOutput) as any;
    nextDay.invoice = { receiptNumber: '004999', issueDate: '2026-11-15', purchaseTime: '09:00' };
    provider.setReplies([{ raw: nextDay }]);
    const again = await uploadFixture(USER_A, { ...fixture('woolworths-grocery'), style: 'faded' });
    await processDocument(again, deps);
    assert.equal((await load(again)).status, EDocumentStatus.COMPLETED);
  });
});

describe('pipeline: limits, cache and merchant memory', () => {
  it('enforces the monthly document limit before any model call', async () => {
    const limited = { ...deps, config: testConfig({ monthlyLimit: 2 }) };
    const ids: string[] = [];
    for (const id of ['woolworths-grocery', 'coles-mixed-gst', 'ampol-fuel']) {
      provider.setReplies([{ raw: fixture(id).modelOutput }]);
      const docId = await uploadFixture(USER_A, fixture(id));
      ids.push(docId);
      await processDocument(docId, limited);
    }
    const third = await load(ids[2]);
    assert.deepEqual([third.status, third.failure!.code, third.failure!.retryable, third.ai.calls], ['FAILED', 'MONTHLY_LIMIT_EXCEEDED', true, 0]);
    assert.equal((await ReceiptUsage.findOne({ userId: USER_A }).lean())!.documents, 2);

    // Another user's allowance is unaffected.
    provider.setReplies([{ raw: fixture('ampol-fuel').modelOutput }]);
    const other = await uploadFixture(USER_B, fixture('ampol-fuel'));
    assert.equal((await processDocument(other, limited)).status, EDocumentStatus.COMPLETED);
  });

  it('reserves quota atomically under concurrency', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, () => reserveQuota(USER_A, '2027-01', 3)));
    assert.equal(results.filter(Boolean).length, 3);
    assert.equal((await ReceiptUsage.findOne({ userId: USER_A, period: '2027-01' }).lean())!.documents, 3);
    assert.equal(await reserveQuota(USER_A, '2027-02', 0), false);
  });

  it('reuses the cached extraction on reprocess unless forced', async () => {
    const f = fixture('faded-receipt');
    provider.setReplies([{ raw: f.modelOutput }]);
    const id = await uploadFixture(USER_A, f);
    await processDocument(id, deps);
    assert.equal((await load(id)).status, EDocumentStatus.NEEDS_REVIEW);

    await ReceiptDocument.updateOne({ _id: id }, { status: EDocumentStatus.QUEUED });
    await processDocument(id, deps);
    assert.equal(provider.calls.length, 1);
    assert.equal((await load(id)).ai.cacheHit, true);

    await ReceiptDocument.updateOne({ _id: id }, { status: EDocumentStatus.QUEUED });
    await processDocument(id, deps, { force: true });
    assert.equal(provider.calls.length, 2);
    assert.equal((await ReceiptUsage.findOne({ userId: USER_A }).lean())!.documents, 1); // one document, however often it is re-read
  });

  it('reuses the user\'s category for a merchant and warns when the ABN changes', async () => {
    const first = await uploadFixture(USER_A, fixture('restaurant-surcharge'));
    provider.setReplies([{ raw: fixture('restaurant-surcharge').modelOutput }]);
    await processDocument(first, deps);
    const profile = await MerchantProfile.findOne({ userId: USER_A, merchantKey: 'harbour-lane-bistro' }).lean();
    assert.deepEqual([profile!.documentCount, profile!.abns.length], [1, 1]);

    await MerchantProfile.updateOne({ _id: profile!._id }, { preferredCategory: 'business' });
    const later = structuredClone(fixture('restaurant-surcharge').modelOutput) as any;
    later.invoice = { issueDate: '2026-12-05', purchaseTime: '20:10' };
    later.merchant.abn = fixture('ampol-fuel').truth.abn;
    provider.setReplies([{ raw: later }]);
    const second = await uploadFixture(USER_A, { ...fixture('restaurant-surcharge'), style: 'faded' });
    await processDocument(second, deps);
    const doc = await load(second);
    assert.deepEqual([doc.current!.category, doc.enrichment!.categorySource], ['business', 'user_preference']);
    assert.ok(doc.validation!.warnings.some((w) => w.code === 'ABN_DIFFERS_FROM_PREVIOUS'));
    assert.equal(doc.current!.merchant.name, 'Harbour Lane Bistro');
  });
});

describe('SQS worker', () => {
  const event = (bodies: unknown[]): SQSEvent =>
    ({ Records: bodies.map((body, i) => ({ messageId: `m${i}`, body: JSON.stringify(body), attributes: { ApproximateReceiveCount: '1' } })) }) as unknown as SQSEvent;
  const s3Event = (key: string) => ({ Records: [{ eventName: 'ObjectCreated:Put', s3: { object: { key: encodeURIComponent(key) } } }] });

  beforeEach(() => setPipelineDepsForTests(deps));
  after(() => setPipelineDepsForTests(null));

  it('processes an S3 upload notification end to end', async () => {
    const id = await uploadFixture(USER_A, fixture('woolworths-grocery'));
    const key = (await load(id)).source.key;
    const response = await worker(event([s3Event(key)]));
    assert.deepEqual(response.batchItemFailures, []);
    assert.equal((await load(id)).status, EDocumentStatus.COMPLETED);
    assert.equal((await Bill.findOne({ receiptDocumentId: id }).lean())!.status, EBillStatus.ACTIVE);
  });

  it('ignores objects that are not a registered upload', async () => {
    const id = await uploadFixture(USER_A, fixture('woolworths-grocery'));
    const forged = documentKey(USER_B, id, 'png'); // right document ID, wrong owner prefix
    const response = await worker(event([s3Event(forged), s3Event('receipts/legacy/file.jpg'), { Event: 's3:TestEvent' }]));
    assert.deepEqual(response.batchItemFailures, []);
    assert.equal((await load(id)).status, EDocumentStatus.UPLOADED);
    assert.equal(provider.calls.length, 0);
  });

  it('reports only the failed message so the rest of the batch is not retried', async () => {
    const ok = await uploadFixture(USER_A, fixture('woolworths-grocery'));
    const flaky = await uploadFixture(USER_A, fixture('coles-mixed-gst'));
    provider.setReplies([{ raw: fixture('woolworths-grocery').modelOutput }, { error: throttled() }]);
    const response = await worker(event([{ documentId: ok }, { documentId: flaky }]));
    assert.deepEqual(response.batchItemFailures, [{ itemIdentifier: 'm1' }]);
    assert.deepEqual([(await load(ok)).status, (await load(flaky)).status], ['COMPLETED', 'QUEUED']);
  });
});
