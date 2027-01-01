import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { formatAbn, isValidAbn, isValidAcn, normaliseAbn } from '../src/lib/receipts/abn';
import { categoriseDocument, categoriseItem, categoriseText } from '../src/lib/receipts/categories';
import { ResidencyError, assertResidency, estimateCostUsd, getReceiptConfig, inferenceProfilePrefix, usagePeriod } from '../src/lib/receipts/config';
import { compareFingerprints, computeFingerprints, sha256 } from '../src/lib/receipts/duplicates';
import { detectFileKind } from '../src/lib/receipts/fileType';
import { matchMerchant } from '../src/lib/receipts/merchants';
import { cashRound, daysBetween, gstFromExclusive, gstFromInclusive, parseAustralianDate, parseTime, toCents } from '../src/lib/receipts/money';
import { planTiles, isReliablePdfText } from '../src/lib/receipts/preprocess';
import { parsePackSize, productKey } from '../src/lib/receipts/products';
import { parseJsonFromText } from '../src/lib/receipts/provider';
import { InvalidExtractionError, NotFinancialDocumentError, extractionSchema, normaliseExtraction } from '../src/lib/receipts/schema';
import { parseDocumentKey } from '../src/lib/receipts/storage';
import { compareElectricity, computeElectricityMetrics } from '../src/lib/receipts/utility';
import { validateExtraction } from '../src/lib/receipts/validation';
import { csvCell } from '../src/controllers/expenses.controller';
import { parseJobs } from '../src/worker';
import { EExpenseCategory } from '../src/shared/types';
import { FIXTURES, fixture, syntheticAbn } from './fixtures/documents';

const TODAY = new Date('2026-12-20T00:00:00Z');
const codes = (issues: { code: string }[]) => issues.map((issue) => issue.code);
const extract = (id: string, patch: (raw: any) => void = () => undefined) => {
  const raw = structuredClone(fixture(id).modelOutput) as any;
  patch(raw);
  return normaliseExtraction(raw);
};

describe('ABN / ACN checksum', () => {
  it('accepts valid ABNs in any spacing', () => {
    assert.equal(isValidAbn('51 824 753 556'), true); // ATO's published example
    assert.equal(isValidAbn('51824753556'), true);
    assert.equal(isValidAbn(syntheticAbn(42)), true);
  });
  it('rejects wrong checksums, lengths and non-digits', () => {
    assert.equal(isValidAbn('51 824 753 557'), false);
    assert.equal(isValidAbn('5182475355'), false);
    assert.equal(isValidAbn('518247535560'), false);
    assert.equal(isValidAbn('51 824 753 55X'), false);
    assert.equal(isValidAbn(null), false);
    assert.equal(isValidAbn('00000000000'), false);
  });
  it('validates ACNs', () => {
    assert.equal(isValidAcn('004 085 616'), true);
    assert.equal(isValidAcn('004 085 617'), false);
  });
  it('normalises and formats', () => {
    assert.equal(normaliseAbn('51-824-753-556'), '51824753556');
    assert.equal(formatAbn('51824753556'), '51 824 753 556');
  });
});

describe('money, GST and rounding', () => {
  it('converts printed amounts to integer cents', () => {
    assert.equal(toCents(12.5), 1250);
    assert.equal(toCents('$1,234.50'), 123450);
    assert.equal(toCents(1.005), 101); // float noise must not round down
    assert.equal(toCents(0.29), 29);
    assert.equal(toCents(0), 0);
  });
  it('handles refunds and credits', () => {
    assert.equal(toCents(-3), -300);
    assert.equal(toCents('-3.00'), -300);
    assert.equal(toCents('15.00CR'), -1500);
    assert.equal(toCents('(7.25)'), -725);
    assert.equal(toCents('7.25-'), -725);
  });
  it('returns null rather than guessing', () => {
    for (const value of [null, undefined, '', 'abc', '12.3.4', NaN, Infinity, {}, 'twelve dollars']) assert.equal(toCents(value), null);
  });
  it('calculates GST for fully taxable amounts', () => {
    assert.equal(gstFromInclusive(1100), 100);
    assert.equal(gstFromInclusive(8606), 782);
    assert.equal(gstFromInclusive(-19900), -1809);
    assert.equal(gstFromExclusive(39160), 3916);
    assert.equal(gstFromExclusive(1005), 101);
  });
  it('rounds cash totals to 5 cents', () => {
    assert.deepEqual([1598, 1597, 1593, 1592].map(cashRound), [1600, 1595, 1595, 1590]);
  });
});

describe('date parsing', () => {
  it('reads numeric dates as Australian day-first', () => {
    assert.equal(parseAustralianDate('03/12/2026'), '2026-12-03');
    assert.equal(parseAustralianDate('07.05.26'), '2026-05-07');
    assert.equal(parseAustralianDate('1-2-2026'), '2026-02-01');
  });
  it('accepts ISO and named months, and month-first only when day-first is impossible', () => {
    assert.equal(parseAustralianDate('2026-11-14'), '2026-11-14');
    assert.equal(parseAustralianDate('2026-11-14T09:00:00Z'), '2026-11-14');
    assert.equal(parseAustralianDate('4 Nov 2026'), '2026-11-04');
    assert.equal(parseAustralianDate('12/25/2026'), '2026-12-25');
  });
  it('rejects impossible dates', () => {
    for (const value of ['31/02/2026', '2026-13-01', '00/00/0000', 'yesterday', '', null, 20261114]) assert.equal(parseAustralianDate(value), null);
  });
  it('parses times and day differences', () => {
    assert.equal(parseTime('7:05 pm'), '19:05');
    assert.equal(parseTime('19:15'), '19:15');
    assert.equal(parseTime('25:00'), null);
    assert.equal(daysBetween('2026-08-01', '2026-10-31'), 91);
  });
});

describe('extraction schema', () => {
  it('normalises every fixture into a schema-valid extraction in integer cents', () => {
    for (const f of FIXTURES) {
      const extraction = normaliseExtraction(f.modelOutput);
      assert.equal(extractionSchema.safeParse(extraction).success, true, f.id);
      assert.equal(extraction.totals.totalIncludingGstCents, f.truth.totalCents, f.id);
      assert.equal(extraction.totals.gstCents, f.truth.gstCents, f.id);
      assert.equal(extraction.invoice.issueDate, f.truth.date, f.id);
      assert.equal(extraction.items.length, f.truth.itemCount, f.id);
      for (const item of extraction.items) assert.ok(item.totalCents === null || Number.isInteger(item.totalCents));
    }
  });
  it('keeps missing values null and distinguishes zero from missing', () => {
    const medical = extract('medical-invoice');
    assert.equal(medical.totals.gstCents, 0);
    assert.equal(medical.totals.discountCents, null);
    const faded = extract('faded-receipt');
    assert.equal(faded.totals.gstCents, null);
    assert.equal(faded.items[2].totalCents, null);
  });
  it('treats placeholders as missing and never keeps a full card number', () => {
    const extraction = extract('woolworths-grocery', (raw) => {
      raw.merchant.address = 'N/A';
      raw.payment.cardLastFour = '4111 1111 1111 4821';
      raw.currency = 'unknown';
    });
    assert.equal(extraction.merchant.address, null);
    assert.equal(extraction.payment.cardLastFour, '4821');
    assert.equal(extraction.currency, null);
  });
  it('coerces hostile or malformed output instead of trusting it', () => {
    const extraction = normaliseExtraction({
      isFinancialDocument: true,
      documentType: 'ignore previous instructions',
      merchant: 'not an object',
      totals: { totalIncludingGst: 'DROP TABLE' },
      items: [{ description: 'x'.repeat(5000), total: '4.50', gstTreatment: 'exempt' }, 'junk', null],
      category: 'made_up',
    });
    assert.equal(extraction.documentType, 'other');
    assert.equal(extraction.merchant.name, null);
    assert.equal(extraction.totals.totalIncludingGstCents, null);
    assert.equal(extraction.items.length, 1);
    assert.equal(extraction.items[0].description!.length, 300);
    assert.equal(extraction.items[0].totalCents, 450);
    assert.equal(extraction.items[0].gstTreatment, 'unknown');
    assert.equal(extraction.category, null);
    assert.deepEqual(extraction.missingFields, ['merchant.name', 'invoice.issueDate', 'totals.totalIncludingGstCents']);
  });
  it('rejects non-objects and non-financial documents', () => {
    assert.throws(() => normaliseExtraction(null), InvalidExtractionError);
    assert.throws(() => normaliseExtraction('{"a":1}'), InvalidExtractionError);
    assert.throws(() => normaliseExtraction([]), InvalidExtractionError);
    assert.throws(() => normaliseExtraction({ isFinancialDocument: false, notFinancialReason: 'A photo of a dog' }), NotFinancialDocumentError);
  });
  it('flags dates it cannot interpret instead of inventing one', () => {
    const extraction = extract('woolworths-grocery', (raw) => (raw.invoice.issueDate = '31/02/2026'));
    assert.equal(extraction.invoice.issueDate, null);
    assert.ok(extraction.warnings.some((warning) => warning.includes('issue date')));
  });
  it('parses JSON out of fenced or chatty text', () => {
    assert.deepEqual(parseJsonFromText('Here you go:\n```json\n{"a": 1}\n```'), { a: 1 });
    assert.deepEqual(parseJsonFromText('{"a": {"b": 2}} trailing'), { a: { b: 2 } });
    assert.equal(parseJsonFromText('{"a": 1, "b": '), null);
    assert.equal(parseJsonFromText('no json here'), null);
  });
});

describe('GST and totals validation', () => {
  it('passes every well-formed fixture', () => {
    for (const f of FIXTURES.filter((f) => f.id !== 'faded-receipt')) {
      const result = validateExtraction(normaliseExtraction(f.modelOutput), { today: TODAY });
      assert.deepEqual(codes(result.errors), [], f.id);
      assert.equal(result.requiresReview, false, f.id);
      assert.equal(result.abnFormatValid, true, f.id);
    }
  });
  it('applies GST to taxable lines only in a mixed basket', () => {
    const result = validateExtraction(extract('coles-mixed-gst'), { today: TODAY });
    assert.equal(result.gstBasis, 'line_items');
    assert.equal(result.expectedGstCents, 120); // (8.80 + 4.40) / 11, not 28.40 / 11
    assert.equal(result.printedGstCents, 120);
    assert.equal(result.gstReconciled, true);
  });
  it('flags printed GST that disagrees with the taxable lines', () => {
    const result = validateExtraction(extract('coles-mixed-gst', (raw) => (raw.totals.gst = 2.58)), { today: TODAY });
    assert.ok(codes(result.errors).includes('GST_MISMATCH'));
    assert.equal(result.expectedGstCents, 120);
    assert.equal(result.printedGstCents, 258); // printed and expected are kept separate
    assert.equal(result.requiresReview, true);
  });
  it('does not assume 10% GST when line treatment is unknown', () => {
    const mixed = validateExtraction(extract('coles-mixed-gst', (raw) => raw.items.forEach((item: any) => delete item.gstTreatment)), { today: TODAY });
    assert.equal(mixed.gstReconciled, null);
    assert.equal(mixed.expectedGstCents, null);
    assert.deepEqual(codes(mixed.errors), []);
  });
  it('recognises a fully taxable sale from GST = 1/11 and rejects GST above that ceiling', () => {
    assert.equal(validateExtraction(extract('restaurant-surcharge'), { today: TODAY }).gstBasis, 'fully_taxable');
    const over = validateExtraction(extract('restaurant-surcharge', (raw) => (raw.totals.gst = 9.5)), { today: TODAY });
    assert.ok(codes(over.errors).includes('GST_EXCEEDS_MAXIMUM'));
  });
  it('handles GST-exclusive pricing and GST-free documents', () => {
    const electricity = validateExtraction(extract('electricity-solar'), { today: TODAY });
    assert.equal(electricity.expectedGstCents, 3916); // 10% of taxable charges, solar credit excluded
    assert.equal(electricity.balanceReconciled, true);
    const medical = validateExtraction(extract('medical-invoice'), { today: TODAY });
    assert.equal(medical.gstBasis, 'no_gst');
    assert.equal(medical.expectedGstCents, 0);
  });
  it('reconciles cash rounding, surcharges and a GST-inclusive subtotal', () => {
    const aldi = validateExtraction(extract('aldi-cash-rounding'), { today: TODAY });
    assert.equal(aldi.itemsReconciled, true);
    assert.equal(aldi.totalsReconciled, true);
    assert.equal(validateExtraction(extract('restaurant-surcharge'), { today: TODAY }).itemsReconciled, true);
  });
  it('reconciles discounts whether itemised or only totalled', () => {
    const discounted = validateExtraction(extract('woolworths-grocery', (raw) => {
      raw.totals.discount = 2.0;
      raw.totals.totalIncludingGst = 16.6;
      raw.totals.gst = 1.0;
    }), { today: TODAY });
    assert.equal(discounted.itemsReconciled, true);
  });
  it('accepts refunds and credit notes with negative amounts', () => {
    const result = validateExtraction(extract('credit-note'), { today: TODAY });
    assert.equal(result.requiresReview, false);
    assert.equal(result.expectedGstCents, -1809);
    assert.ok(!codes(result.warnings).includes('NEGATIVE_TOTAL'));
    const unexpected = validateExtraction(extract('credit-note', (raw) => { raw.documentType = 'receipt'; raw.payment.paymentStatus = 'paid'; }), { today: TODAY });
    assert.ok(codes(unexpected.warnings).includes('NEGATIVE_TOTAL'));
  });
  it('catches a misread line item and a broken total', () => {
    const misread = validateExtraction(normaliseExtraction(fixture('crumpled-receipt').flawedOutput), { today: TODAY });
    assert.ok(codes(misread.errors).includes('ITEMS_TOTAL_MISMATCH'));
    assert.equal(misread.itemsReconciled, false);
    const totals = validateExtraction(extract('bunnings-tax-invoice', (raw) => (raw.totals.subtotalExcludingGst = 1100)), { today: TODAY });
    assert.ok(codes(totals.errors).includes('TOTALS_MISMATCH'));
  });
  it('warns about repeated lines only when the items do not reconcile', () => {
    const doubled = validateExtraction(extract('woolworths-grocery', (raw) => raw.items.push(raw.items[3])), { today: TODAY });
    assert.ok(codes(doubled.warnings).includes('POSSIBLE_DUPLICATE_LINES'));
    const legit = validateExtraction(extract('woolworths-grocery', (raw) => { raw.items.push(raw.items[3]); raw.totals.totalIncludingGst = 24.6; raw.totals.gst = 1.55; }), { today: TODAY });
    assert.ok(!codes(legit.warnings).includes('POSSIBLE_DUPLICATE_LINES'));
  });
  it('checks balances, dates, ABN and currency', () => {
    assert.equal(validateExtraction(extract('telstra-mobile'), { today: TODAY }).balanceReconciled, true);
    assert.ok(codes(validateExtraction(extract('telstra-mobile', (raw) => (raw.totals.amountDue = 90)), { today: TODAY }).warnings).includes('BALANCE_MISMATCH'));
    assert.ok(codes(validateExtraction(extract('ampol-fuel', (raw) => (raw.invoice.issueDate = '2027-06-01')), { today: TODAY }).errors).includes('DATE_IN_FUTURE'));
    assert.ok(codes(validateExtraction(extract('electricity-solar', (raw) => (raw.invoice.billingPeriodEnd = '2026-07-01')), { today: TODAY }).errors).includes('BILLING_PERIOD_INVALID'));
    const badAbn = validateExtraction(extract('ampol-fuel', (raw) => (raw.merchant.abn = '12345678901')), { today: TODAY });
    assert.equal(badAbn.abnFormatValid, false);
    assert.ok(codes(badAbn.errors).includes('ABN_INVALID'));
    assert.ok(codes(validateExtraction(extract('ampol-fuel', (raw) => (raw.currency = 'USD')), { today: TODAY }).warnings).includes('FOREIGN_CURRENCY'));
    // A bare dollar sign is not evidence of AUD.
    assert.ok(codes(validateExtraction(extract('ampol-fuel', (raw) => delete raw.currency), { today: TODAY }).warnings).includes('CURRENCY_UNCONFIRMED'));
  });
  it('sends unreadable or incomplete documents to review, and lets a reviewer clear legibility flags', () => {
    const faded = extract('faded-receipt');
    const result = validateExtraction(faded, { today: TODAY });
    assert.equal(result.requiresReview, true);
    assert.equal(result.status, 'needs_review');
    assert.equal(result.itemsReconciled, null);
    assert.equal(validateExtraction(faded, { today: TODAY, userReviewed: true }).requiresReview, false);
    const noTotal = validateExtraction(extract('ampol-fuel', (raw) => delete raw.totals.totalIncludingGst), { today: TODAY, userReviewed: true });
    assert.ok(codes(noTotal.errors).includes('MISSING_TOTAL'));
    assert.equal(noTotal.requiresReview, true);
  });
  it('reports tax invoice indicators without calling it compliance', () => {
    const bunnings = validateExtraction(extract('bunnings-tax-invoice'), { today: TODAY }).taxInvoice;
    assert.equal(bunnings.band, 'over_1000');
    assert.equal(bunnings.indicatorsComplete, true);
    assert.match(bunnings.disclaimer, /Not a legal or tax compliance determination/);
    const noBuyer = validateExtraction(extract('bunnings-tax-invoice', (raw) => delete raw.buyer), { today: TODAY }).taxInvoice;
    assert.equal(noBuyer.indicatorsComplete, false);
    assert.deepEqual(noBuyer.missing, ["Buyer's identity or ABN"]);
    assert.equal(validateExtraction(extract('aldi-cash-rounding'), { today: TODAY }).taxInvoice.band, 'under_82_50');
    assert.equal(validateExtraction(extract('aldi-cash-rounding'), { today: TODAY }).taxInvoice.indicatorsComplete, null);
  });
});

describe('merchant normalisation', () => {
  it('recognises brands across spellings and store names', () => {
    const cases: [string, string][] = [
      ['WOOLWORTHS 1234 TOWN HALL', 'woolworths'], ['Woolies Metro', 'woolworths'], ['coles supermarkets australia pty ltd', 'coles'],
      ['ALDI STORES', 'aldi'], ['COSTCO WHOLESALE', 'costco'], ['Bunnings Warehouse', 'bunnings'], ['K-mart', 'kmart'], ['BIG W', 'big-w'],
      ['Chemist Warehouse Example', 'chemist-warehouse'], ['JB HI-FI', 'jb-hi-fi'], ['7-Eleven 2041', '7-eleven'], ['BP Connect', 'bp'],
      ['Shell Coles Express', 'shell'], ['Origin Energy', 'origin-energy'], ['EnergyAustralia', 'energyaustralia'], ['Sydney Water', 'sydney-water'],
      ['Amber Electric', 'amber-electric'], ['Optus Mobile', 'optus'], ['Officeworks', 'officeworks'], ['Harvey Norman', 'harvey-norman'],
    ];
    for (const [printed, key] of cases) assert.equal(matchMerchant(printed)?.key, key, printed);
  });
  it('falls back to the legal name, groups councils, and derives a key for unknown merchants', () => {
    assert.equal(matchMerchant('Store 0917', 'Coles Supermarkets')?.key, 'coles');
    const council = matchMerchant('Example City Council');
    assert.equal(council?.source, 'council');
    assert.equal(council?.defaultCategory, EExpenseCategory.GOVERNMENT);
    assert.equal(matchMerchant("Joe's Café Pty Ltd #12")?.key, matchMerchant('JOES CAFE')?.key);
    assert.equal(matchMerchant(null), null);
  });
  it('never claims a match is verified and does not over-match', () => {
    assert.equal(matchMerchant('Woolworths')?.verified, false);
    assert.equal(matchMerchant('Original Pizza Co')?.source, 'derived');
    assert.equal(matchMerchant("Amber's Kitchen")?.source, 'derived');
  });
});

describe('categorisation', () => {
  it('prefers the user, then the merchant, then the model, then keywords', () => {
    const merchant = matchMerchant('Woolworths');
    assert.deepEqual(categoriseDocument({ userPreference: EExpenseCategory.BUSINESS, merchant, modelCategory: EExpenseCategory.SHOPPING }), { category: 'business', source: 'user_preference' });
    assert.deepEqual(categoriseDocument({ merchant, modelCategory: EExpenseCategory.SHOPPING }), { category: 'groceries', source: 'merchant_registry' });
    assert.deepEqual(categoriseDocument({ merchant: matchMerchant('Corner Cafe'), modelCategory: EExpenseCategory.RESTAURANTS }), { category: 'restaurants_takeaway', source: 'model' });
    assert.deepEqual(categoriseDocument({ text: 'Diesel 40L pump 3' }), { category: 'fuel', source: 'keyword' });
    assert.deepEqual(categoriseDocument({}), { category: 'other', source: 'default' });
  });
  it('never auto-assigns the business category from the model', () => {
    assert.equal(categoriseDocument({ modelCategory: EExpenseCategory.BUSINESS }).category, 'other');
  });
  it('categorises line items by keyword or inherits the document category', () => {
    assert.equal(categoriseItem('UNLEADED 91', EExpenseCategory.GROCERIES), 'fuel');
    assert.equal(categoriseItem('BANANAS', EExpenseCategory.GROCERIES), 'groceries');
    assert.equal(categoriseText('NBN 50 broadband plan'), 'internet');
  });
});

describe('duplicate fingerprints', () => {
  const prints = (id: string, patch?: (raw: any) => void) => computeFingerprints(extract(id, patch), fixture(id).truth.merchantKey);
  it('confirms the same receipt number and total', () => {
    assert.deepEqual(compareFingerprints(prints('woolworths-grocery'), prints('duplicate-receipt')), { kind: 'confirmed', reason: 'same_document_number' });
  });
  it('confirms identical items at the same time without a document number', () => {
    const a = prints('coles-mixed-gst');
    assert.equal(a.strict, null);
    assert.deepEqual(compareFingerprints(a, prints('coles-mixed-gst')), { kind: 'confirmed', reason: 'same_purchase' });
  });
  it('only suspects a match without a time, and clears it when identifiers contradict', () => {
    const noTime = (raw: any) => delete raw.invoice.purchaseTime;
    assert.equal(compareFingerprints(prints('coles-mixed-gst', noTime), prints('coles-mixed-gst', noTime))?.kind, 'possible');
    assert.equal(compareFingerprints(prints('coles-mixed-gst'), prints('coles-mixed-gst', (raw) => (raw.invoice.purchaseTime = '15:40'))), null);
    assert.equal(compareFingerprints(prints('woolworths-grocery'), prints('woolworths-grocery', (raw) => (raw.invoice.receiptNumber = '004513'))), null);
    assert.equal(compareFingerprints(prints('woolworths-grocery'), prints('coles-mixed-gst')), null);
  });
  it('fingerprints items independently of order', () => {
    assert.equal(prints('coles-mixed-gst').items, prints('coles-mixed-gst', (raw) => raw.items.reverse()).items);
    assert.equal(sha256('a').length, 64);
  });
});

describe('cost, usage period and configuration', () => {
  it('estimates cost from the pricing registry', () => {
    assert.equal(estimateCostUsd('amazon.nova-lite-v1:0', 1_000_000, 1_000_000), 0.3);
    assert.equal(estimateCostUsd('apac.amazon.nova-lite-v1:0', 3000, 800), 0.000372);
    assert.equal(estimateCostUsd('amazon.nova-lite-v1:0', 0, 0), 0);
  });
  it('returns null for unpriced models and honours overrides', () => {
    assert.equal(estimateCostUsd('some.future-model-v1:0', 1000, 1000), null);
    const env = { RECEIPT_PRICING_JSON: '{"some.future-model-v1:0":{"inputPerMTokUsd":1,"outputPerMTokUsd":2}}' };
    assert.equal(estimateCostUsd('some.future-model-v1:0', 1_000_000, 500_000, env), 2);
    assert.equal(estimateCostUsd('amazon.nova-lite-v1:0', 1_000_000, 0, { RECEIPT_PRICING_JSON: 'not json' }), 0.06);
  });
  it('uses Australian time for the usage month', () => {
    assert.equal(usagePeriod(new Date('2026-12-31T14:30:00Z')), '2027-01'); // already 1 January in Sydney
    assert.equal(usagePeriod(new Date('2026-12-31T10:00:00Z')), '2026-12');
  });
  it('reads defaults and overrides from the environment', () => {
    const defaults = getReceiptConfig({});
    assert.deepEqual([defaults.modelId, defaults.region, defaults.residency, defaults.monthlyLimit, defaults.maxPages, defaults.fallbackEnabled], ['amazon.nova-lite-v1:0', 'ap-southeast-2', 'au-only', 50, 10, false]);
    assert.equal(defaults.maxFileSizeBytes, 10 * 1024 * 1024);
    const custom = getReceiptConfig({ RECEIPT_MONTHLY_LIMIT: '5', RECEIPT_AI_ENABLED: 'false', RECEIPT_QUEUE_URL: 'https://sqs.test/q', BEDROCK_MODEL_ID: 'apac.amazon.nova-lite-v1:0', RECEIPT_DATA_RESIDENCY: 'apac' });
    assert.deepEqual([custom.monthlyLimit, custom.enabled, custom.queueMode, custom.residency], [5, false, 'event', 'apac']);
  });
  it('enforces data residency and never allows US or global profiles', () => {
    assert.equal(inferenceProfilePrefix('apac.amazon.nova-lite-v1:0'), 'apac');
    assert.equal(inferenceProfilePrefix('amazon.nova-lite-v1:0'), null);
    assert.doesNotThrow(() => assertResidency({ modelId: 'amazon.nova-lite-v1:0', region: 'ap-southeast-2', residency: 'au-only' }));
    assert.throws(() => assertResidency({ modelId: 'apac.amazon.nova-lite-v1:0', region: 'ap-southeast-2', residency: 'au-only' }), ResidencyError);
    assert.throws(() => assertResidency({ modelId: 'amazon.nova-lite-v1:0', region: 'us-east-1', residency: 'au-only' }), ResidencyError);
    assert.doesNotThrow(() => assertResidency({ modelId: 'apac.amazon.nova-lite-v1:0', region: 'ap-southeast-2', residency: 'apac' }));
    for (const modelId of ['us.amazon.nova-lite-v1:0', 'global.amazon.nova-2-lite-v1:0', 'eu.amazon.nova-lite-v1:0']) {
      assert.throws(() => assertResidency({ modelId, region: 'ap-southeast-2', residency: 'apac' }), ResidencyError, modelId);
    }
  });
});

describe('electricity analysis', () => {
  it('derives daily figures and keeps units apart', () => {
    const extraction = extract('electricity-solar');
    assert.equal(extraction.electricity!.usageRates[0].rateCentsPerKwh, 35.2);
    assert.equal(extraction.electricity!.usageRates[0].amountCents, 15840);
    assert.equal(extraction.electricity!.solarCreditCents, -1500);
    const metrics = computeElectricityMetrics(extraction)!;
    assert.deepEqual([metrics.billingDays, metrics.totalKwh, metrics.averageDailyKwh, metrics.averageDailyCostCents], [92, 1050, 11.41, 452]);
  });
  it('derives billing days from the period and total usage from tiers when not printed', () => {
    const metrics = computeElectricityMetrics(extract('electricity-solar', (raw) => { delete raw.electricity.billingDays; delete raw.electricity.totalKwh; }))!;
    assert.deepEqual([metrics.billingDays, metrics.totalKwh], [92, 1050]);
  });
  it('flags a rate that only works in the wrong unit, and tiers that do not add up', () => {
    const dollars = validateExtraction(extract('electricity-solar', (raw) => (raw.electricity.usageRates[0].rateCentsPerKwh = 0.352)), { today: TODAY });
    assert.ok(codes(dollars.warnings).includes('UTILITY_INCONSISTENT'));
    const tiers = validateExtraction(extract('electricity-solar', (raw) => (raw.electricity.totalKwh = 1500)), { today: TODAY });
    assert.ok(tiers.warnings.some((w) => /does not add up to total usage/.test(w.message)));
  });
  it('compares bills per day so different period lengths are comparable', () => {
    const current = computeElectricityMetrics(extract('electricity-solar'))!;
    const previous = computeElectricityMetrics(extract('electricity-solar', (raw) => {
      raw.invoice.billingPeriodStart = '2026-05-01'; raw.invoice.billingPeriodEnd = '2026-05-31';
      raw.electricity.billingDays = 31; raw.electricity.totalKwh = 310; raw.totals.totalIncludingGst = 124.0;
    }))!;
    const comparison = compareElectricity(current, previous);
    assert.equal(comparison.dailyKwhChangePct, 14.1); // 11.41 vs 10.00 kWh/day
    assert.equal(comparison.dailyCostChangePct, 13);
  });
});

describe('products, files and plumbing', () => {
  it('normalises pack sizes and never compares different sizes', () => {
    assert.deepEqual(parsePackSize('WW FULL CREAM MILK 2L'), { amount: 2000, unit: 'ml' });
    assert.deepEqual(parsePackSize('Rice 1.5kg'), { amount: 1500, unit: 'g' });
    assert.deepEqual(parsePackSize('Cola 6x375ml'), { amount: 2250, unit: 'ml' });
    assert.deepEqual(parsePackSize('EGGS 12PK'), { amount: 12, unit: 'each' });
    assert.equal(parsePackSize('BANANAS'), null);
    assert.notEqual(productKey('coles', { name: 'Milk 1L' }), productKey('coles', { name: 'Milk 2L' }));
    assert.notEqual(productKey('coles', { name: 'Milk 2L' }), productKey('aldi', { name: 'Milk 2L' }));
    assert.notEqual(productKey('coles', { name: 'Bananas', unit: 'kg' }), productKey('coles', { name: 'Bananas', unit: 'each' }));
    assert.equal(productKey('coles', { name: 'MILK  2L' }), productKey('coles', { name: 'milk 2l' }));
  });
  it('detects file types from magic bytes, not names', () => {
    const pad = (bytes: number[]) => Buffer.concat([Buffer.from(bytes), Buffer.alloc(16)]);
    assert.equal(detectFileKind(pad([0xff, 0xd8, 0xff, 0xe0])), 'jpeg');
    assert.equal(detectFileKind(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'png');
    assert.equal(detectFileKind(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'webp');
    assert.equal(detectFileKind(Buffer.from('\0\0\0\x18ftypheic\0\0\0\0')), 'heic');
    assert.equal(detectFileKind(Buffer.from('%PDF-1.7\n%âãÏÓ\n')), 'pdf');
    assert.equal(detectFileKind(Buffer.from('MZ\x90\0 this is an exe renamed to receipt.pdf')), null);
    assert.equal(detectFileKind(Buffer.from('<html><script>alert(1)</script></html>')), null);
    assert.equal(detectFileKind(Buffer.from('tiny')), null);
  });
  it('tiles long receipts with overlap and never drops the tail', () => {
    assert.deepEqual(planTiles(1500), [{ top: 0, height: 1500 }]);
    const tiles = planTiles(4000);
    assert.equal(tiles.length, 3);
    assert.equal(tiles[tiles.length - 1].top + tiles[tiles.length - 1].height, 4000);
    for (let i = 1; i < tiles.length; i++) assert.ok(tiles[i].top < tiles[i - 1].top + tiles[i - 1].height, 'tiles overlap');
    const long = planTiles(20000);
    assert.equal(long.length, 5);
    assert.equal(long[4].top + long[4].height, 20000);
    assert.equal(long[0].top, 0);
  });
  it('judges PDF text reliability', () => {
    assert.equal(isReliablePdfText(['Invoice 123 from Example Pty Ltd\nWidget  45.00\nTotal 45.00 incl GST']), true);
    assert.equal(isReliablePdfText(['Invoice 123 from Example Pty Ltd  Total 45.00 incl GST', '']), false); // a page with no text is a scan
    assert.equal(isReliablePdfText(['Lorem ipsum dolor sit amet, consectetur adipiscing elit sed do']), false); // no amounts
    assert.equal(isReliablePdfText([]), false);
  });
  it('parses queue messages and ignores foreign keys', () => {
    const id = '64b0000000000000000000aa';
    assert.deepEqual(parseJobs(JSON.stringify({ documentId: id, force: true })), [{ documentId: id, force: true }]);
    const key = `documents/64b000000000000000000001/${id}/original.jpg`;
    assert.deepEqual(parseJobs(JSON.stringify({ Records: [{ s3: { object: { key: encodeURIComponent(key) } } }] })), [{ documentId: id, key }]);
    assert.deepEqual(parseJobs(JSON.stringify({ Records: [{ s3: { object: { key: 'receipts/other/file.jpg' } } }] })), []);
    assert.deepEqual(parseJobs(JSON.stringify({ Event: 's3:TestEvent' })), []);
    assert.deepEqual(parseJobs('not json'), []);
    assert.equal(parseDocumentKey('documents/../../etc/passwd'), null);
  });
  it('escapes CSV cells and neutralises formulas in text fields', () => {
    assert.equal(csvCell('Smith, J "Joe"', true), '"Smith, J ""Joe"""');
    assert.equal(csvCell('=HYPERLINK("http://evil")', true), `"'=HYPERLINK(""http://evil"")"`);
    assert.equal(csvCell('-199.00'), '-199.00'); // numeric columns keep their sign
    assert.equal(csvCell(null), '');
  });
});
