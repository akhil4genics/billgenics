/**
 * Synthetic Australian documents. Merchant brands are real (so recognition can
 * be tested); every store, ABN, number, amount and person is invented. ABNs are
 * generated to pass the checksum and do not belong to the brands shown.
 *
 * Each fixture carries the printed text (rendered to an image/PDF on demand),
 * a recorded model output in the model-facing format, and hand-verified ground truth.
 */
import { isValidAbn } from '../../src/lib/receipts/abn';
import type { RenderStyle } from './render';

/** Deterministic checksum-valid ABN derived from a seed. */
export function syntheticAbn(seed: number): string {
  for (let n = 10_000_000_000 + seed * 7919; ; n++) {
    if (isValidAbn(String(n))) return String(n);
  }
}

type Item = { description: string; total: number; quantity?: number; unitPrice?: number; unit?: string; gstTreatment?: string; productCode?: string; page?: number };

export interface DocumentFixture {
  id: string;
  title: string;
  format: 'image' | 'pdf';
  style?: RenderStyle;
  /** Printed lines; for PDFs one array per page. */
  pages: string[][];
  /** What a correct model response looks like (model-facing schema, dollars). */
  modelOutput: Record<string, unknown>;
  /** A flawed first response, for fixtures that exercise the correction loop. */
  flawedOutput?: Record<string, unknown>;
  truth: {
    merchantKey: string;
    merchantName: string;
    abn: string | null;
    date: string;
    totalCents: number;
    gstCents: number | null;
    itemCount: number;
    category: string;
  };
  expectedStatus: 'COMPLETED' | 'NEEDS_REVIEW' | 'DUPLICATE';
}

const money = (value: number) => value.toFixed(2);
const itemLines = (items: Item[]) => items.map((item) => `${item.description.padEnd(30)}${money(item.total).padStart(9)}${item.gstTreatment === 'gst_free' ? ' %' : ''}`);

function output(base: Record<string, unknown>): Record<string, unknown> {
  return { isFinancialDocument: true, country: 'AU', currency: 'AUD', warnings: [], unreadableSections: [], ...base };
}

const abn = { woolworths: syntheticAbn(1), coles: syntheticAbn(2), aldi: syntheticAbn(3), costco: syntheticAbn(4), bunnings: syntheticAbn(5), ampol: syntheticAbn(6), bistro: syntheticAbn(7), agl: syntheticAbn(8), telstra: syntheticAbn(9), clinic: syntheticAbn(10), harvey: syntheticAbn(11), cafe: syntheticAbn(12), hardware: syntheticAbn(13) };

/* 1 ─ Woolworths: mixed basket, GST on taxable lines only */
const woolworthsItems: Item[] = [
  { description: 'WW FULL CREAM MILK 2L', total: 3.1, gstTreatment: 'gst_free', quantity: 1, unitPrice: 3.1 },
  { description: 'WHOLEMEAL BREAD 700G', total: 4.5, gstTreatment: 'gst_free', quantity: 1, unitPrice: 4.5 },
  { description: 'DISHWASHING LIQUID 900ML', total: 5.0, gstTreatment: 'taxable', quantity: 1, unitPrice: 5.0 },
  { description: 'DARK CHOCOLATE 180G', total: 6.0, gstTreatment: 'taxable', quantity: 2, unitPrice: 3.0 },
];
const woolworths: DocumentFixture = {
  id: 'woolworths-grocery',
  title: 'Woolworths grocery receipt',
  format: 'image',
  pages: [[
    'Woolworths', 'Example Town 4321', `ABN ${abn.woolworths}`, 'TAX INVOICE', 'Receipt 004512   14/11/2026 17:42', '',
    ...itemLines(woolworthsItems), '', 'TOTAL                          $18.60', 'GST INCLUDED IN TOTAL           $1.00', 'EFTPOS  ************4821', '% = GST free item',
  ]],
  modelOutput: output({
    documentType: 'tax_invoice',
    merchant: { name: 'Woolworths', abn: abn.woolworths, suburb: 'Example Town', postcode: '4321' },
    invoice: { receiptNumber: '004512', issueDate: '2026-11-14', purchaseTime: '17:42' },
    payment: { paymentMethod: 'EFTPOS', paymentStatus: 'paid', cardLastFour: '4821' },
    totals: { gst: 1.0, totalIncludingGst: 18.6 },
    statesTaxInvoice: true,
    pricesIncludeGst: true,
    items: woolworthsItems,
    category: 'groceries',
    fieldEvidence: [{ field: 'totals.totalIncludingGst', text: 'TOTAL $18.60', page: 1, basis: 'observed' }],
  }),
  truth: { merchantKey: 'woolworths', merchantName: 'Woolworths', abn: abn.woolworths, date: '2026-11-14', totalCents: 1860, gstCents: 100, itemCount: 4, category: 'groceries' },
  expectedStatus: 'COMPLETED',
};

/* 2 ─ Coles: mixed GST */
const colesItems: Item[] = [
  { description: 'BANANAS CAVENDISH', total: 3.2, gstTreatment: 'gst_free', quantity: 0.8, unitPrice: 4.0, unit: 'kg' },
  { description: 'CHICKEN BREAST FILLET', total: 12.0, gstTreatment: 'gst_free' },
  { description: 'SHAMPOO 400ML', total: 8.8, gstTreatment: 'taxable' },
  { description: 'COLA 1.25L', total: 4.4, gstTreatment: 'taxable' },
];
const coles: DocumentFixture = {
  id: 'coles-mixed-gst',
  title: 'Coles receipt with mixed GST',
  format: 'image',
  pages: [['coles', 'Sample Plaza', `ABN ${abn.coles}`, 'Tax Invoice', '03/12/2026 09:15  Store 0917', '', ...itemLines(colesItems), '', 'Total for 4 items             $28.40', 'GST INCLUDED                   $1.20', 'Mastercard']],
  modelOutput: output({
    documentType: 'tax_invoice',
    merchant: { name: 'Coles', abn: abn.coles, storeNumber: '0917' },
    invoice: { issueDate: '2026-12-03', purchaseTime: '09:15' },
    payment: { paymentMethod: 'Mastercard', paymentStatus: 'paid' },
    totals: { gst: 1.2, totalIncludingGst: 28.4 },
    statesTaxInvoice: true,
    pricesIncludeGst: true,
    items: colesItems,
    category: 'groceries',
  }),
  truth: { merchantKey: 'coles', merchantName: 'Coles', abn: abn.coles, date: '2026-12-03', totalCents: 2840, gstCents: 120, itemCount: 4, category: 'groceries' },
  expectedStatus: 'COMPLETED',
};

/* 3 ─ ALDI: cash rounding, GST-inclusive subtotal, DD.MM.YY date */
const aldiItems: Item[] = [
  { description: 'Laundry Liquid 2L', total: 5.99, gstTreatment: 'taxable', productCode: '704113' },
  { description: 'Sponges 6pk', total: 2.49, gstTreatment: 'taxable', productCode: '704220' },
];
const aldi: DocumentFixture = {
  id: 'aldi-cash-rounding',
  title: 'ALDI receipt paid in cash',
  format: 'image',
  pages: [['ALDI STORES', 'A LIMITED PARTNERSHIP', 'SAMPLEVILLE', `ABN: ${abn.aldi}`, 'Tax Invoice', '', ...itemLines(aldiItems), '', 'SUBTOTAL (INCL. GST)            8.48', 'Rounding                        0.02', 'Total (INCL GST)              $ 8.50', 'Cash                          $ 8.50', 'B 10.0% Net   7.71 GST          0.77', '19.09.26 18:05']],
  modelOutput: output({
    documentType: 'tax_invoice',
    merchant: { name: 'ALDI STORES', legalName: 'ALDI STORES A LIMITED PARTNERSHIP', abn: abn.aldi, suburb: 'SAMPLEVILLE' },
    invoice: { issueDate: '19.09.26', purchaseTime: '18:05' },
    payment: { paymentMethod: 'Cash', paymentStatus: 'paid' },
    totals: { subtotalExcludingGst: 8.48, gst: 0.77, totalIncludingGst: 8.5, rounding: 0.02, amountPaid: 8.5 },
    statesTaxInvoice: true,
    pricesIncludeGst: true,
    items: aldiItems,
    category: 'groceries',
  }),
  truth: { merchantKey: 'aldi', merchantName: 'ALDI STORES', abn: abn.aldi, date: '2026-09-19', totalCents: 850, gstCents: 77, itemCount: 2, category: 'groceries' },
  expectedStatus: 'COMPLETED',
};

/* 4 ─ Costco: two-page PDF */
const costcoItems: Item[] = Array.from({ length: 14 }, (_, i) => ({
  description: `KS BULK ITEM ${String(i + 1).padStart(2, '0')}`,
  productCode: String(880100 + i),
  total: 11 + i,
  gstTreatment: 'taxable',
  page: i < 8 ? 1 : 2,
}));
const costcoTotal = costcoItems.reduce((sum, item) => sum + item.total, 0); // 245.00
const costco: DocumentFixture = {
  id: 'costco-multipage',
  title: 'Costco multipage receipt (digital PDF)',
  format: 'pdf',
  pages: [
    ['Costco Wholesale', `ABN ${abn.costco}`, 'TAX INVOICE  Member 1110000001', 'Invoice 778812   22/10/2026', '', ...itemLines(costcoItems.slice(0, 8)), 'Page 1 of 2'],
    [...itemLines(costcoItems.slice(8)), '', `TOTAL                        ${money(costcoTotal)}`, `TOTAL INCLUDES GST            ${money(costcoTotal / 11)}`, 'VISA', 'Page 2 of 2'],
  ],
  modelOutput: output({
    documentType: 'tax_invoice',
    merchant: { name: 'Costco Wholesale', abn: abn.costco },
    invoice: { invoiceNumber: '778812', issueDate: '2026-10-22' },
    payment: { paymentMethod: 'VISA', paymentStatus: 'paid' },
    totals: { gst: Math.round((costcoTotal / 11) * 100) / 100, totalIncludingGst: costcoTotal },
    statesTaxInvoice: true,
    pricesIncludeGst: true,
    items: costcoItems,
    category: 'groceries',
  }),
  truth: { merchantKey: 'costco', merchantName: 'Costco Wholesale', abn: abn.costco, date: '2026-10-22', totalCents: costcoTotal * 100, gstCents: Math.round((costcoTotal * 100) / 11), itemCount: 14, category: 'groceries' },
  expectedStatus: 'COMPLETED',
};

/* 5 ─ Bunnings: tax invoice over $1,000 with buyer details */
const bunningsItems: Item[] = [
  { description: 'TREATED PINE 90X45 5.4M', total: 742.5, quantity: 45, unitPrice: 16.5, gstTreatment: 'taxable' },
  { description: 'CONCRETE MIX 20KG', total: 252.0, quantity: 28, unitPrice: 9.0, gstTreatment: 'taxable' },
  { description: 'GALV BOLT M12 PK10', total: 250.5, quantity: 15, unitPrice: 16.7, gstTreatment: 'taxable' },
];
const bunnings: DocumentFixture = {
  id: 'bunnings-tax-invoice',
  title: 'Bunnings tax invoice over $1,000',
  format: 'pdf',
  pages: [['Bunnings Warehouse', `ABN ${abn.bunnings}`, 'TAX INVOICE 5530-118822', 'Date: 05/11/2026', 'Sold to: Example Carpentry Pty Ltd', '', ...itemLines(bunningsItems), '', 'Subtotal ex GST              1131.82', 'GST                           113.18', 'TOTAL                        1245.00', 'PowerPass account']],
  modelOutput: output({
    documentType: 'tax_invoice',
    merchant: { name: 'Bunnings Warehouse', abn: abn.bunnings },
    buyer: { name: 'Example Carpentry Pty Ltd' },
    invoice: { invoiceNumber: '5530-118822', issueDate: '2026-11-05' },
    payment: { paymentMethod: 'Account', paymentStatus: 'unpaid' },
    totals: { subtotalExcludingGst: 1131.82, gst: 113.18, totalIncludingGst: 1245.0 },
    statesTaxInvoice: true,
    pricesIncludeGst: true,
    items: bunningsItems,
    category: 'home_maintenance',
  }),
  truth: { merchantKey: 'bunnings', merchantName: 'Bunnings Warehouse', abn: abn.bunnings, date: '2026-11-05', totalCents: 124500, gstCents: 11318, itemCount: 3, category: 'home_maintenance' },
  expectedStatus: 'COMPLETED',
};

/* 6 ─ Fuel */
const fuel: DocumentFixture = {
  id: 'ampol-fuel',
  title: 'Fuel receipt',
  format: 'image',
  pages: [['AMPOL FOODARY SAMPLETON', `ABN ${abn.ampol}`, 'TAX INVOICE', '28/11/2026 07:58', '', 'PUMP 04 UNLEADED 91', '45.32 L @ $1.899/L              86.06', '', 'TOTAL                          $86.06', 'GST INCLUDED                    $7.82', 'VISA DEBIT']],
  modelOutput: output({
    documentType: 'tax_invoice',
    merchant: { name: 'AMPOL FOODARY SAMPLETON', abn: abn.ampol },
    invoice: { issueDate: '2026-11-28', purchaseTime: '07:58' },
    payment: { paymentMethod: 'VISA DEBIT', paymentStatus: 'paid' },
    totals: { gst: 7.82, totalIncludingGst: 86.06 },
    statesTaxInvoice: true,
    pricesIncludeGst: true,
    items: [{ description: 'UNLEADED 91', quantity: 45.32, unit: 'L', unitPrice: 1.899, total: 86.06, gstTreatment: 'taxable' }],
    category: 'fuel',
  }),
  truth: { merchantKey: 'ampol', merchantName: 'AMPOL FOODARY SAMPLETON', abn: abn.ampol, date: '2026-11-28', totalCents: 8606, gstCents: 782, itemCount: 1, category: 'fuel' },
  expectedStatus: 'COMPLETED',
};

/* 7 ─ Restaurant with card surcharge, no per-line GST markers */
const restaurant: DocumentFixture = {
  id: 'restaurant-surcharge',
  title: 'Restaurant receipt with card surcharge',
  format: 'image',
  pages: [['Harbour Lane Bistro', `ABN ${abn.bistro}`, 'Table 12   21/11/2026 19:48', '', '2 x Pasta of the day           52.00', '1 x Garlic bread                9.00', '2 x Sparkling water            19.00', '', 'Subtotal                       80.00', 'Card surcharge 1.5%             1.20', 'TOTAL                         $81.20', 'Includes GST of                 $7.38']],
  modelOutput: output({
    documentType: 'receipt',
    merchant: { name: 'Harbour Lane Bistro', abn: abn.bistro },
    invoice: { issueDate: '2026-11-21', purchaseTime: '19:48' },
    payment: { paymentMethod: 'Card', paymentStatus: 'paid' },
    totals: { subtotalExcludingGst: 80.0, gst: 7.38, totalIncludingGst: 81.2, surcharge: 1.2 },
    pricesIncludeGst: true,
    items: [
      { description: 'Pasta of the day', quantity: 2, unitPrice: 26.0, total: 52.0 },
      { description: 'Garlic bread', quantity: 1, unitPrice: 9.0, total: 9.0 },
      { description: 'Sparkling water', quantity: 2, unitPrice: 9.5, total: 19.0 },
    ],
    category: 'restaurants_takeaway',
  }),
  truth: { merchantKey: 'harbour-lane-bistro', merchantName: 'Harbour Lane Bistro', abn: abn.bistro, date: '2026-11-21', totalCents: 8120, gstCents: 738, itemCount: 3, category: 'restaurants_takeaway' },
  expectedStatus: 'COMPLETED',
};

/* 8 ─ Electricity bill with solar exports (GST-exclusive charges) */
const electricity: DocumentFixture = {
  id: 'electricity-solar',
  title: 'Electricity bill with solar exports',
  format: 'pdf',
  pages: [[
    'AGL Sales Pty Limited', `ABN ${abn.agl}`, 'Tax invoice 9000112233   Issued 04/11/2026', 'NMI 6100000000X', 'Billing period 01/08/2026 to 31/10/2026 (92 days)', '',
    'Peak usage       450 kWh @ 35.2 c/kWh     158.40', 'Off-peak usage   600 kWh @ 22.0 c/kWh     132.00', 'Supply charge    92 days @ 110.0 c/day    101.20', 'Solar feed-in    300 kWh @ 5.0 c/kWh      -15.00 CR', '',
    'Charges ex GST after credits            376.60', 'GST                                      39.16', 'Total due                               415.76', 'Due date 25/11/2026', 'BPAY Biller code 000000  Ref 9000112233',
  ]],
  modelOutput: output({
    documentType: 'utility_bill',
    merchant: { name: 'AGL Sales Pty Limited', abn: abn.agl },
    invoice: { invoiceNumber: '9000112233', issueDate: '2026-11-04', dueDate: '2026-11-25', billingPeriodStart: '2026-08-01', billingPeriodEnd: '2026-10-31' },
    payment: { paymentStatus: 'unpaid', bpayBillerCode: '000000', bpayReference: '9000112233' },
    totals: { subtotalExcludingGst: 376.6, gst: 39.16, totalIncludingGst: 415.76, amountDue: 415.76 },
    statesTaxInvoice: true,
    pricesIncludeGst: false,
    items: [
      { description: 'Peak usage', quantity: 450, unit: 'kWh', total: 158.4, gstTreatment: 'taxable' },
      { description: 'Off-peak usage', quantity: 600, unit: 'kWh', total: 132.0, gstTreatment: 'taxable' },
      { description: 'Supply charge', quantity: 92, unit: 'days', total: 101.2, gstTreatment: 'taxable' },
      { description: 'Solar feed-in', quantity: 300, unit: 'kWh', total: -15.0, gstTreatment: 'gst_free' },
    ],
    category: 'electricity',
    electricity: {
      nmi: '6100000000X', billingDays: 92, totalKwh: 1050, peakKwh: 450, offPeakKwh: 600, dailySupplyChargeCentsPerDay: 110,
      usageRates: [{ label: 'Peak', kwh: 450, rateCentsPerKwh: 35.2, amount: 158.4 }, { label: 'Off-peak', kwh: 600, rateCentsPerKwh: 22.0, amount: 132.0 }],
      solarExportKwh: 300, feedInTariffCentsPerKwh: 5.0, solarCredit: -15.0,
    },
  }),
  truth: { merchantKey: 'agl', merchantName: 'AGL Sales Pty Limited', abn: abn.agl, date: '2026-11-04', totalCents: 41576, gstCents: 3916, itemCount: 4, category: 'electricity' },
  expectedStatus: 'COMPLETED',
};

/* 9 ─ Telecommunications bill with a carried balance that was paid */
const telco: DocumentFixture = {
  id: 'telstra-mobile',
  title: 'Telecommunications bill',
  format: 'pdf',
  pages: [['Telstra Limited', `ABN ${abn.telstra}`, 'Tax Invoice T-55500011   Bill date 02/12/2026', 'Account 2000 0000 0000', '', 'Previous balance                 65.00', 'Payment received - thank you    -65.00', 'Upfront Mobile Plan              65.00', '', 'Total new charges (incl GST $5.91)  65.00', 'Amount due                       65.00', 'Due 16/12/2026']],
  modelOutput: output({
    documentType: 'utility_bill',
    merchant: { name: 'Telstra Limited', abn: abn.telstra },
    invoice: { invoiceNumber: 'T-55500011', issueDate: '2026-12-02', dueDate: '2026-12-16' },
    payment: { paymentStatus: 'unpaid' },
    totals: { gst: 5.91, totalIncludingGst: 65.0, previousBalance: 65.0, amountPaid: 65.0, amountDue: 65.0 },
    statesTaxInvoice: true,
    pricesIncludeGst: true,
    items: [{ description: 'Upfront Mobile Plan', total: 65.0, gstTreatment: 'taxable' }],
    category: 'telecommunications',
  }),
  truth: { merchantKey: 'telstra', merchantName: 'Telstra Limited', abn: abn.telstra, date: '2026-12-02', totalCents: 6500, gstCents: 591, itemCount: 1, category: 'telecommunications' },
  expectedStatus: 'COMPLETED',
};

/* 10 ─ Medical invoice: GST-free supply */
const medical: DocumentFixture = {
  id: 'medical-invoice',
  title: 'Medical invoice (GST-free)',
  format: 'pdf',
  pages: [['Riverbend Family Practice', `ABN ${abn.clinic}`, 'Invoice 20417   Date 09/11/2026', 'Patient: Sample Patient', '', 'Standard consultation (item 23)   85.00', '', 'GST                                0.00', 'Total                             85.00', 'Paid by EFTPOS                    85.00', 'Balance                            0.00']],
  modelOutput: output({
    documentType: 'invoice',
    merchant: { name: 'Riverbend Family Practice', abn: abn.clinic },
    buyer: { name: 'Sample Patient' },
    invoice: { invoiceNumber: '20417', issueDate: '2026-11-09' },
    payment: { paymentMethod: 'EFTPOS', paymentStatus: 'paid' },
    totals: { gst: 0, totalIncludingGst: 85.0, amountPaid: 85.0, amountDue: 0 },
    items: [{ description: 'Standard consultation (item 23)', total: 85.0, gstTreatment: 'gst_free' }],
    category: 'healthcare',
  }),
  truth: { merchantKey: 'riverbend-family-practice', merchantName: 'Riverbend Family Practice', abn: abn.clinic, date: '2026-11-09', totalCents: 8500, gstCents: 0, itemCount: 1, category: 'healthcare' },
  expectedStatus: 'COMPLETED',
};

/* 11 ─ Credit note: negative amounts */
const creditNote: DocumentFixture = {
  id: 'credit-note',
  title: 'Credit note / refund',
  format: 'pdf',
  pages: [['Harvey Norman', `ABN ${abn.harvey}`, 'ADJUSTMENT NOTE CN-30991   18/11/2026', 'Refund for returned goods', '', 'Bluetooth speaker (returned)    -199.00', '', 'GST                              -18.09', 'Total credit                    -199.00', 'Refunded to card']],
  modelOutput: output({
    documentType: 'credit_note',
    merchant: { name: 'Harvey Norman', abn: abn.harvey },
    invoice: { invoiceNumber: 'CN-30991', issueDate: '2026-11-18' },
    payment: { paymentStatus: 'refunded' },
    totals: { gst: -18.09, totalIncludingGst: -199.0 },
    pricesIncludeGst: true,
    items: [{ description: 'Bluetooth speaker (returned)', total: -199.0, gstTreatment: 'taxable' }],
    category: 'shopping',
  }),
  truth: { merchantKey: 'harvey-norman', merchantName: 'Harvey Norman', abn: abn.harvey, date: '2026-11-18', totalCents: -19900, gstCents: -1809, itemCount: 1, category: 'shopping' },
  expectedStatus: 'COMPLETED',
};

/* 12 ─ Faded receipt: the model cannot read part of it and says so */
const faded: DocumentFixture = {
  id: 'faded-receipt',
  title: 'Faded thermal receipt',
  format: 'image',
  style: 'faded',
  pages: [['Corner Street Cafe', `ABN ${abn.cafe}`, '30/11/2026 08:12', '', 'Flat white                      5.50', 'Toasted sandwich               12.00', 'Muffin                          6.50', '', 'TOTAL                         $24.00']],
  modelOutput: output({
    documentType: 'receipt',
    merchant: { name: 'Corner Street Cafe', abn: abn.cafe },
    invoice: { issueDate: '2026-11-30', purchaseTime: '08:12' },
    payment: { paymentStatus: 'unknown' },
    totals: { totalIncludingGst: 24.0 },
    items: [{ description: 'Flat white', total: 5.5 }, { description: 'Toasted sandwich', total: 12.0 }, { description: 'Muffin' }],
    category: 'restaurants_takeaway',
    warnings: ['Third line item amount is faded'],
    unreadableSections: ['Amount on the last item line'],
  }),
  truth: { merchantKey: 'corner-street-cafe', merchantName: 'Corner Street Cafe', abn: abn.cafe, date: '2026-11-30', totalCents: 2400, gstCents: null, itemCount: 3, category: 'restaurants_takeaway' },
  expectedStatus: 'NEEDS_REVIEW',
};

/* 13 ─ Crumpled receipt: first read drops a digit, the correction pass fixes it */
const crumpledItems: Item[] = [
  { description: 'Paint roller kit', total: 24.95, gstTreatment: 'taxable' },
  { description: 'Drop sheet 3.6m', total: 12.5, gstTreatment: 'taxable' },
  { description: 'Masking tape 48mm', total: 7.55, gstTreatment: 'taxable' },
];
const crumpledBase = {
  documentType: 'tax_invoice',
  merchant: { name: 'Hillside Hardware', abn: abn.hardware },
  invoice: { receiptNumber: 'R-88120', issueDate: '2026-11-26', purchaseTime: '11:03' },
  payment: { paymentMethod: 'EFTPOS', paymentStatus: 'paid' },
  totals: { gst: 4.09, totalIncludingGst: 45.0 },
  statesTaxInvoice: true,
  pricesIncludeGst: true,
  category: 'home_maintenance',
};
const crumpled: DocumentFixture = {
  id: 'crumpled-receipt',
  title: 'Crumpled receipt',
  format: 'image',
  style: 'crumpled',
  pages: [['Hillside Hardware', `ABN ${abn.hardware}`, 'TAX INVOICE  R-88120', '26/11/2026 11:03', '', ...itemLines(crumpledItems), '', 'TOTAL                         $45.00', 'GST INCLUDED                   $4.09', 'EFTPOS']],
  modelOutput: output({ ...crumpledBase, items: crumpledItems }),
  flawedOutput: output({ ...crumpledBase, items: [{ ...crumpledItems[0], total: 24.35 }, crumpledItems[1], crumpledItems[2]] }),
  truth: { merchantKey: 'hillside-hardware', merchantName: 'Hillside Hardware', abn: abn.hardware, date: '2026-11-26', totalCents: 4500, gstCents: 409, itemCount: 3, category: 'home_maintenance' },
  expectedStatus: 'COMPLETED',
};

/* 14 ─ The Woolworths receipt photographed a second time (different bytes, same purchase) */
const duplicate: DocumentFixture = {
  ...woolworths,
  id: 'duplicate-receipt',
  title: 'Second photo of the Woolworths receipt',
  style: 'crumpled',
  expectedStatus: 'DUPLICATE',
};

export const FIXTURES: DocumentFixture[] = [woolworths, coles, aldi, costco, bunnings, fuel, restaurant, electricity, telco, medical, creditNote, faded, crumpled, duplicate];

export const fixture = (id: string): DocumentFixture => {
  const found = FIXTURES.find((f) => f.id === id);
  if (!found) throw new Error(`Unknown fixture ${id}`);
  return found;
};
