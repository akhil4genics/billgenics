import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import app from '../src/app';
import Bill, { EBillStatus, EEntryMethod } from '../src/models/Bill';
import MerchantProfile from '../src/models/MerchantProfile';
import ReceiptDocument, { EDocumentStatus } from '../src/models/ReceiptDocument';
import { setPipelineDepsForTests } from '../src/lib/receipts/deps';
import { fixture, type DocumentFixture } from './fixtures/documents';
import { buildFixtureFile } from './fixtures/build';
import { MemoryStorage, MockProvider, USER_A, USER_B, USER_C, resetDatabase, startDatabase, stopDatabase, testConfig, tokenFor } from './helpers';

let storage: MemoryStorage;
let provider: MockProvider;

const as = (userId: string) => ({ Authorization: `Bearer ${tokenFor(userId)}` });
const api = () => request(app);

function configure(overrides = {}) {
  setPipelineDepsForTests({ storage, provider, config: testConfig(overrides) });
}

/** The browser flow: ask for an upload URL, PUT the file, confirm. Processing runs inline in tests. */
async function submit(userId: string, f: DocumentFixture, replies?: unknown[]): Promise<string> {
  provider.setReplies((replies ?? [f.modelOutput]).map((raw) => ({ raw })));
  const file = await buildFixtureFile(f);
  const created = await api().post('/api/receipts/upload-url').set(as(userId)).send({ filename: `${f.id}.${file.extension}`, contentType: file.contentType, size: file.bytes.length });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const { documentId, uploadUrl } = created.body.data;
  storage.files.set(uploadUrl.replace('https://storage.test/upload/', ''), file.bytes);
  const confirmed = await api().post('/api/receipts').set(as(userId)).send({ documentId });
  assert.equal(confirmed.status, 202, JSON.stringify(confirmed.body));
  return documentId;
}

before(startDatabase);
after(async () => {
  setPipelineDepsForTests(null);
  await stopDatabase();
});
beforeEach(async () => {
  await resetDatabase();
  storage = new MemoryStorage();
  provider = new MockProvider([{ raw: fixture('woolworths-grocery').modelOutput }]);
  configure();
});

describe('receipts API: authentication and upload', () => {
  it('requires a valid token on every route', async () => {
    const id = '64b0000000000000000000aa';
    const calls = [
      api().post('/api/receipts/upload-url'), api().post('/api/receipts'), api().get('/api/receipts'), api().get(`/api/receipts/${id}`),
      api().get(`/api/receipts/${id}/status`), api().patch(`/api/receipts/${id}`), api().post(`/api/receipts/${id}/confirm`),
      api().post(`/api/receipts/${id}/reprocess`), api().delete(`/api/receipts/${id}`), api().get('/api/expenses/summary'),
      api().get('/api/expenses/export'), api().get('/api/usage/receipt-processing'),
    ];
    for (const call of calls) assert.equal((await call).status, 401);
    assert.equal((await api().get('/api/receipts').set({ Authorization: 'Bearer forged.token.value' })).status, 401);
  });

  it('validates upload requests and rejects malformed IDs', async () => {
    const post = (body: object) => api().post('/api/receipts/upload-url').set(as(USER_A)).send(body);
    assert.equal((await post({ filename: 'a.exe', contentType: 'application/x-msdownload', size: 10 })).body.code, 'VALIDATION_FAILED');
    assert.equal((await post({ filename: 'a.pdf', contentType: 'application/pdf', size: 11 * 1024 * 1024 })).body.code, 'FILE_TOO_LARGE');
    assert.equal((await post({ contentType: 'application/pdf', size: 10 })).status, 400);
    assert.equal((await api().get('/api/receipts/not-an-id').set(as(USER_A))).status, 400);
    assert.equal(await ReceiptDocument.countDocuments({}), 0);
  });

  it('issues a scoped upload URL, refuses to confirm before the file exists, then processes it', async () => {
    const created = await api().post('/api/receipts/upload-url').set(as(USER_A)).send({ filename: 'receipt.png', contentType: 'image/png', size: 2048 });
    const { documentId, uploadUrl } = created.body.data;
    assert.ok(uploadUrl.includes(`documents/${USER_A}/${documentId}/original.png`)); // key is derived server-side from the caller
    assert.equal(created.body.data.expiresInSeconds, 300);

    const early = await api().post('/api/receipts').set(as(USER_A)).send({ documentId });
    assert.deepEqual([early.status, early.body.code], [409, 'FILE_NOT_UPLOADED']);

    storage.files.set(uploadUrl.replace('https://storage.test/upload/', ''), (await buildFixtureFile(fixture('woolworths-grocery'))).bytes);
    const confirmed = await api().post('/api/receipts').set(as(USER_A)).send({ documentId });
    assert.deepEqual([confirmed.status, confirmed.body.data.status], [202, 'COMPLETED']);

    // Confirming again is harmless: same result, no second model call, no second bill.
    const again = await api().post('/api/receipts').set(as(USER_A)).send({ documentId });
    assert.deepEqual([again.status, again.body.data.status], [202, 'COMPLETED']);
    assert.equal(provider.calls.length, 1);
    assert.equal(await Bill.countDocuments({}), 1);
  });

  it('returns the document with a short-lived preview URL and no internal fields', async () => {
    const id = await submit(USER_A, fixture('woolworths-grocery'));
    const { body } = await api().get(`/api/receipts/${id}`).set(as(USER_A));
    const doc = body.data;
    assert.match(doc.previewUrl, /^https:\/\/storage\.test\/download\//);
    assert.equal(doc.source.key, undefined);
    assert.equal(doc.dedupe, undefined);
    assert.equal(doc.lockExpiresAt, undefined);
    assert.deepEqual([doc.status, doc.current.totals.totalIncludingGstCents, doc.validation.gstReconciled, doc.ai.modelId], ['COMPLETED', 1860, true, 'amazon.nova-lite-v1:0']);

    const status = await api().get(`/api/receipts/${id}/status`).set(as(USER_A));
    assert.deepEqual([status.body.data.status, status.body.data.current], ['COMPLETED', undefined]);
  });

  it('lists with filtering, search, sorting and pagination', async () => {
    await submit(USER_A, fixture('woolworths-grocery'));
    await submit(USER_A, fixture('ampol-fuel'));
    await submit(USER_A, fixture('faded-receipt'));
    const list = (query: string) => api().get(`/api/receipts?${query}`).set(as(USER_A)).then((res) => res.body.data);

    assert.equal((await list('')).total, 3);
    assert.deepEqual((await list('status=NEEDS_REVIEW')).documents.map((d: any) => d.current.merchant.name), ['Corner Street Cafe']);
    assert.equal((await list('q=ampol')).total, 1);
    assert.equal((await list('q=.*')).total, 0); // search text is not a regular expression
    assert.deepEqual((await list('sort=total&order=desc')).documents.map((d: any) => d.current.totals.totalIncludingGstCents), [8606, 2400, 1860]);
    assert.deepEqual([(await list('limit=2&page=2')).documents.length, (await list('limit=5000')).limit], [1, 100]);
    assert.equal((await list('from=2026-11-20&to=2026-11-29')).total, 1);
    assert.equal((await list('')).documents[0].extraction, undefined);
  });
});

describe('receipts API: tenant isolation', () => {
  it("never exposes or changes another user's document", async () => {
    const id = await submit(USER_A, fixture('woolworths-grocery'));
    const key = (await ReceiptDocument.findById(id).lean())!.source.key;
    const b = as(USER_B);

    const attempts = [
      api().get(`/api/receipts/${id}`).set(b),
      api().get(`/api/receipts/${id}/status`).set(b),
      api().patch(`/api/receipts/${id}`).set(b).send({ category: 'business' }),
      api().post(`/api/receipts/${id}/confirm`).set(b).send({}),
      api().post(`/api/receipts/${id}/reprocess`).set(b).send({}),
      api().delete(`/api/receipts/${id}`).set(b),
      api().post('/api/receipts').set(b).send({ documentId: id }),
    ];
    for (const attempt of attempts) {
      const res = await attempt;
      assert.deepEqual([res.status, res.body.code], [404, 'NOT_FOUND']); // indistinguishable from a missing document
    }
    assert.equal((await api().get('/api/receipts').set(b)).body.data.total, 0);
    assert.equal((await api().get('/api/expenses/summary?month=11&year=2026').set(b)).body.data.total, 0);
    assert.doesNotMatch((await api().get('/api/expenses/export?from=2026-01-01&to=2026-12-31').set(b)).text, /Woolworths/);

    const untouched = await ReceiptDocument.findById(id).lean();
    assert.deepEqual([untouched!.status, untouched!.current!.category, storage.files.has(key)], ['COMPLETED', 'groceries', true]);
  });
});

describe('receipts API: review and corrections', () => {
  it('applies corrections, tracks what the user changed, revalidates and updates the bill', async () => {
    const id = await submit(USER_A, fixture('woolworths-grocery'));
    const res = await api().patch(`/api/receipts/${id}`).set(as(USER_A)).send({ merchant: { name: 'Woolworths Example Town' }, totals: { gstCents: 150 }, category: 'business', businessExpenseConfirmed: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const doc = res.body.data;

    assert.deepEqual(doc.correctedFields.sort(), ['category', 'merchant.name', 'totals.gstCents']);
    assert.equal(doc.extraction.totals.gstCents, 100); // the AI reading is kept alongside the correction
    assert.equal(doc.current.totals.gstCents, 150);
    assert.ok(doc.validation.errors.some((e: any) => e.code === 'GST_MISMATCH')); // a wrong correction is still checked
    assert.deepEqual([doc.validation.expectedGstCents, doc.validation.printedGstCents], [100, 150]);

    const bill = await Bill.findOne({ receiptDocumentId: id }).lean();
    assert.deepEqual([bill!.storeName, bill!.tax, bill!.expenseCategory, bill!.businessExpense], ['Woolworths Example Town', 1.5, 'business', true]);
    assert.equal((await MerchantProfile.findOne({ userId: USER_A, merchantKey: 'woolworths' }).lean())!.preferredCategory, 'business');
  });

  it('rejects unknown fields, bad values and edits to unprocessed documents', async () => {
    const id = await submit(USER_A, fixture('woolworths-grocery'));
    const patch = (body: object) => api().patch(`/api/receipts/${id}`).set(as(USER_A)).send(body);
    assert.equal((await patch({ userId: USER_B })).status, 400);
    assert.equal((await patch({ status: 'COMPLETED' })).status, 400);
    assert.equal((await patch({ totals: { gstCents: 1.5 } })).status, 400); // cents are integers
    assert.equal((await patch({ invoice: { issueDate: '14/11/2026' } })).status, 400);
    assert.equal((await patch({ category: 'not_a_category' })).status, 400);

    const pending = await api().post('/api/receipts/upload-url').set(as(USER_A)).send({ filename: 'x.png', contentType: 'image/png', size: 10 });
    const res = await api().patch(`/api/receipts/${pending.body.data.documentId}`).set(as(USER_A)).send({ category: 'fuel' });
    assert.deepEqual([res.status, res.body.code], [409, 'NOT_EDITABLE']);
  });

  it('saves a reviewed document as a bill only after the user fixes and confirms it', async () => {
    const id = await submit(USER_A, fixture('faded-receipt'));
    assert.equal(await Bill.countDocuments({}), 0);

    const items = [{ description: 'Flat white', totalCents: 550 }, { description: 'Toasted sandwich', totalCents: 1200 }, { description: 'Muffin', totalCents: 650 }];
    const patched = await api().patch(`/api/receipts/${id}`).set(as(USER_A)).send({ items });
    assert.deepEqual([patched.body.data.validation.itemsReconciled, patched.body.data.status], [true, 'NEEDS_REVIEW']);
    assert.ok(patched.body.data.correctedFields.includes('items'));

    const confirmed = await api().post(`/api/receipts/${id}/confirm`).set(as(USER_A)).send({});
    assert.deepEqual([confirmed.status, confirmed.body.data.status, confirmed.body.data.validation.requiresReview], [200, 'COMPLETED', false]);
    const bill = await Bill.findOne({ receiptDocumentId: id }).lean();
    assert.deepEqual([bill!.total, bill!.items.length, bill!.category], [24, 3, 'dining']);

    await api().post(`/api/receipts/${id}/confirm`).set(as(USER_A)).send({}); // confirming twice keeps one bill
    assert.equal(await Bill.countDocuments({}), 1);
    assert.equal((await MerchantProfile.findOne({ merchantKey: 'corner-street-cafe' }).lean())!.documentCount, 1);
  });

  it('will not confirm a document that still lacks merchant, date or total', async () => {
    const raw = structuredClone(fixture('faded-receipt').modelOutput) as any;
    delete raw.totals.totalIncludingGst;
    const id = await submit(USER_A, fixture('faded-receipt'), [raw]);
    const res = await api().post(`/api/receipts/${id}/confirm`).set(as(USER_A)).send({});
    assert.deepEqual([res.status, res.body.code, res.body.details], [422, 'MISSING_REQUIRED_FIELDS', ['totals.totalIncludingGstCents']]);
    assert.equal(await Bill.countDocuments({}), 0);
  });

  it('keeps a suspected duplicate out of the books until the user decides', async () => {
    await Bill.create({ userId: USER_A, storeName: 'Woolworths', date: new Date('2026-11-14'), total: 18.6, entryMethod: EEntryMethod.MANUAL });
    const id = await submit(USER_A, fixture('woolworths-grocery'));
    const refused = await api().post(`/api/receipts/${id}/confirm`).set(as(USER_A)).send({});
    assert.deepEqual([refused.status, refused.body.code], [409, 'DUPLICATE_UNRESOLVED']);
    const kept = await api().post(`/api/receipts/${id}/confirm`).set(as(USER_A)).send({ keepDuplicate: true });
    assert.equal(kept.body.data.status, 'COMPLETED');
    assert.equal(await Bill.countDocuments({}), 2);
  });
});

describe('receipts API: reprocess, delete, usage', () => {
  it('lets the owner retry a retryable failure but not a permanently invalid file', async () => {
    const id = await submit(USER_A, fixture('coles-mixed-gst'), [null]); // unusable model output → retryable failure
    assert.equal((await ReceiptDocument.findById(id).lean())!.failure!.code, 'AI_INVALID_OUTPUT');
    provider.setReplies([{ raw: fixture('coles-mixed-gst').modelOutput }]);
    const retried = await api().post(`/api/receipts/${id}/reprocess`).set(as(USER_A)).send({});
    assert.deepEqual([retried.status, retried.body.data.status], [202, 'COMPLETED']);

    const done = await api().post(`/api/receipts/${id}/reprocess`).set(as(USER_A)).send({});
    assert.deepEqual([done.status, done.body.code], [409, 'NOT_REPROCESSABLE']);

    const created = await api().post('/api/receipts/upload-url').set(as(USER_A)).send({ filename: 'x.pdf', contentType: 'application/pdf', size: 64 });
    storage.files.set(created.body.data.uploadUrl.replace('https://storage.test/upload/', ''), Buffer.from('GIF89a not accepted'.padEnd(64)));
    await api().post('/api/receipts').set(as(USER_A)).send({ documentId: created.body.data.documentId });
    const invalid = await api().post(`/api/receipts/${created.body.data.documentId}/reprocess`).set(as(USER_A)).send({});
    assert.deepEqual([invalid.status, invalid.body.code], [409, 'NOT_RETRYABLE']);
  });

  it('deletes the stored file and extraction, keeping or removing the bill as asked', async () => {
    const keep = await submit(USER_A, fixture('woolworths-grocery'));
    const keepKey = (await ReceiptDocument.findById(keep).lean())!.source.key;
    assert.equal((await api().delete(`/api/receipts/${keep}`).set(as(USER_A))).status, 200);
    assert.equal(storage.files.has(keepKey), false);
    assert.equal(await ReceiptDocument.findById(keep), null);
    const kept = await Bill.findOne({ storeName: 'Woolworths' }).lean();
    assert.deepEqual([kept!.status, kept!.receiptDocumentId], [EBillStatus.ACTIVE, undefined]);

    const remove = await submit(USER_A, fixture('ampol-fuel'));
    await api().delete(`/api/receipts/${remove}?deleteBill=true`).set(as(USER_A));
    assert.equal((await Bill.findOne({ storeName: /AMPOL/ }).lean())!.status, EBillStatus.DELETED);
    assert.equal((await api().get(`/api/receipts/${remove}`).set(as(USER_A))).status, 404);
  });

  it('reports usage and enforces the monthly limit and the kill switch at upload time', async () => {
    configure({ monthlyLimit: 1 });
    await submit(USER_A, fixture('woolworths-grocery'));
    const usage = (await api().get('/api/usage/receipt-processing').set(as(USER_A))).body.data;
    assert.deepEqual([usage.limit, usage.used, usage.remaining, usage.current.aiCalls, usage.current.inputTokens], [1, 1, 0, 1, 2000]);
    assert.equal(usage.current.estimatedCostUsd, 0.00024);
    assert.equal((await api().get('/api/usage/receipt-processing').set(as(USER_B))).body.data.used, 0);

    const blocked = await api().post('/api/receipts/upload-url').set(as(USER_A)).send({ filename: 'b.png', contentType: 'image/png', size: 10 });
    assert.deepEqual([blocked.status, blocked.body.code], [429, 'MONTHLY_LIMIT_EXCEEDED']);

    configure({ enabled: false });
    const off = await api().post('/api/receipts/upload-url').set(as(USER_B)).send({ filename: 'b.png', contentType: 'image/png', size: 10 });
    assert.deepEqual([off.status, off.body.code], [503, 'RECEIPT_AI_DISABLED']);
  });
});

describe('expenses API', () => {
  const bill = (storeName: string, date: string, total: number, extra: Record<string, unknown> = {}) =>
    ({ userId: USER_A, storeName, date: new Date(`${date}T02:00:00Z`), total, tax: Math.round((total / 11) * 100) / 100, entryMethod: EEntryMethod.MANUAL, category: 'other', ...extra });

  beforeEach(async () => {
    await Bill.create([
      bill('Woolworths Metro', '2026-11-03', 80, { expenseCategory: 'groceries', items: [{ name: 'Milk 2L', quantity: 1, unitPrice: 3.1, total: 3.1 }, { name: 'Milk 1L', quantity: 1, unitPrice: 1.9, total: 1.9 }] }),
      bill('WOOLWORTHS 1234', '2026-11-17', 120, { category: 'grocery', items: [{ name: 'MILK 2L', quantity: 2, unitPrice: 3.4, total: 6.8 }] }),
      bill('Ampol', '2026-11-10', 90, { expenseCategory: 'fuel', businessExpense: true }),
      bill('Gym Co', '2026-11-20', 55, { expenseCategory: 'subscriptions' }),
      bill('Gym Co', '2026-11-21', 55, { expenseCategory: 'subscriptions' }),
      bill('Coles', '2026-10-12', 100, { expenseCategory: 'groceries' }),
      bill('Ampol', '2026-08-05', 20, { expenseCategory: 'fuel' }),
      bill('Deleted Shop', '2026-11-05', 999, { status: EBillStatus.DELETED }),
      { ...bill('Other User Shop', '2026-11-05', 777), userId: USER_B },
    ]);
  });
  const get = (path: string) => api().get(`/api/expenses/${path}`).set(as(USER_A)).then((res) => res.body.data);

  it('summarises a month with month-over-month change, merchants and insights', async () => {
    const summary = await get('summary?month=11&year=2026');
    assert.deepEqual([summary.total, summary.billCount, summary.previousMonthTotal, summary.monthOverMonthPct], [400, 5, 100, 300]);
    assert.deepEqual(summary.byCategory.map((c: any) => [c.category, c.total]), [['groceries', 200], ['subscriptions', 110], ['fuel', 90]]); // legacy "grocery" merged
    assert.deepEqual(summary.topMerchants[0], { merchantKey: 'woolworths', name: 'Woolworths', total: 200, count: 2, lastDate: summary.topMerchants[0].lastDate });
    assert.equal(summary.gstPaid, 36.36);
    assert.deepEqual(summary.possibleDuplicatePayments.map((p: any) => [p.storeName, p.total]), [['Gym Co', 55]]);
    assert.deepEqual(summary.unusualIncreases.map((u: any) => u.category), ['groceries', 'fuel']);
    assert.ok(summary.groceries.averageBasket > 0);
  });

  it('returns category, merchant and monthly breakdowns', async () => {
    const categories = await get('categories?from=2026-10-01&to=2026-11-30');
    assert.equal(categories.categories.find((c: any) => c.category === 'groceries').total, 300);
    const merchants = await get('merchants?from=2026-01-01&to=2026-12-31&limit=2');
    assert.equal(merchants.merchants.length, 2);
    assert.deepEqual([merchants.merchants[0].merchantKey, merchants.merchants[0].total], ['woolworths', 200]);

    // Relative to today so the test does not age: one bill last month, nothing this month.
    const now = new Date();
    const lastMonth = new Date(Date.UTC(now.getFullYear(), now.getMonth() - 1, 15));
    await Bill.create({ userId: USER_C, storeName: 'Monthly Probe', date: lastMonth, total: 42, tax: 3.82, entryMethod: EEntryMethod.MANUAL });
    const monthly = (await api().get('/api/expenses/monthly?months=3').set(as(USER_C))).body.data;
    assert.equal(monthly.months.length, 3);
    assert.deepEqual(monthly.months.map((m: any) => [m.total, m.count]), [[0, 0], [42, 1], [0, 0]]);
    assert.deepEqual([monthly.months[1].month, monthly.months[2].changePct], [lastMonth.getUTCMonth() + 1, -100]);
  });

  it('summarises GST by Australian financial year and separates confirmed business expenses', async () => {
    const gst = await get('gst?fy=2027');
    assert.deepEqual(gst.quarters.map((q: any) => q.total), [20, 500, 0, 0]); // Jul–Sep, Oct–Dec
    assert.deepEqual([gst.totals.total, gst.totals.businessTotal, gst.totals.businessGst], [520, 90, 8.18]);
    assert.match(gst.disclaimer, /not tax advice/);
    assert.equal((await get('gst?fy=2026')).totals.total, 0);
  });

  it('tracks price changes only between identical products', async () => {
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
    const probe = (days: number, items: object[]) => ({ userId: USER_C, storeName: 'Coles Sampleton', date: daysAgo(days), total: 10, entryMethod: EEntryMethod.MANUAL, items });
    await Bill.create([
      probe(60, [{ name: 'Olive Oil 500ml', quantity: 1, unitPrice: 8, total: 8 }, { name: 'Olive Oil 1L', quantity: 1, unitPrice: 14, total: 14 }]),
      probe(5, [{ name: 'OLIVE OIL 500ML', quantity: 2, unitPrice: 9, total: 18 }, { name: 'Bananas', quantity: 1.2, unitPrice: 4.5, unit: 'kg', total: 5.4 }]),
      { ...probe(3, [{ name: 'Olive Oil 500ml', quantity: 1, unitPrice: 6, total: 6 }]), storeName: 'ALDI' }, // another merchant: not comparable
    ]);
    const { products } = (await api().get('/api/expenses/prices').set(as(USER_C))).body.data;
    assert.equal(products.length, 1); // 500ml twice at Coles; the 1L bottle and the ALDI purchase are different products
    assert.deepEqual([products[0].merchant, products[0].packSize, products[0].firstPrice, products[0].latestPrice, products[0].changePct], ['Coles', '500ml', 8, 9, 12.5]);
  });

  it('compares electricity bills per day and masks the meter number', async () => {
    const earlier = structuredClone(fixture('electricity-solar').modelOutput) as any;
    earlier.invoice = { invoiceNumber: '9000110000', issueDate: '2026-08-04', billingPeriodStart: '2026-05-01', billingPeriodEnd: '2026-07-31' };
    earlier.electricity.totalKwh = 1288;
    await submit(USER_A, { ...fixture('electricity-solar'), pages: [[...fixture('electricity-solar').pages[0], 'earlier bill']] }, [earlier]);
    await submit(USER_A, fixture('electricity-solar'));

    const { electricity } = await get('utilities');
    assert.equal(electricity.length, 2);
    assert.deepEqual([electricity[0].issueDate, electricity[0].meter, electricity[0].comparedWithPrevious.dailyKwhChangePct], ['2026-11-04', '••••000X', -18.5]);
    assert.equal(electricity[1].comparedWithPrevious, null);
    assert.doesNotMatch(JSON.stringify(electricity), /6100000000X/);
  });

  it('exports CSV for the range, safely escaped', async () => {
    await Bill.create(bill('=cmd|calc, "Evil" Pty', '2026-11-25', 10));
    const res = await api().get('/api/expenses/export?from=2026-11-01&to=2026-11-30').set(as(USER_A));
    assert.match(res.headers['content-type'], /text\/csv/);
    assert.match(res.headers['content-disposition'], /attachment; filename="billgenics-expenses-2026-11-01\.csv"/);
    const lines = res.text.split('\r\n');
    assert.equal(lines.length, 7); // header + 6 active bills in November
    assert.equal(lines[0].split(',')[0], 'Date');
    assert.ok(lines.includes('2026-11-10,Ampol,,Fuel,0.00,8.18,90.00,,Yes,manual,0'));
    assert.ok(res.text.includes(`"'=cmd|calc, ""Evil"" Pty"`));
    assert.doesNotMatch(res.text, /Deleted Shop|Other User Shop/);
  });
});
