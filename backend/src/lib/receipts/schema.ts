/**
 * Versioned extraction schema for Australian financial documents.
 *
 * Two shapes live here:
 *  1. MODEL_OUTPUT_SCHEMA — the compact JSON Schema handed to the model. Amounts
 *     are decimal dollars exactly as printed, because transcribing "12.50" is
 *     more reliable than asking a model to convert to cents.
 *  2. extractionSchema (Zod) — the stored contract. Integer cents, ISO dates,
 *     null for anything unavailable. normaliseExtraction() converts 1 → 2
 *     deterministically and treats the model output as untrusted input.
 */
import { z } from 'zod';
import { EExpenseCategory } from '../../shared/types';
import { isValidAbn, normaliseAbn } from './abn';
import { parseAustralianDate, parseTime, toCents } from './money';

export const SCHEMA_VERSION = '1.0';

export const DOCUMENT_TYPES = [
  'receipt',
  'tax_invoice',
  'invoice',
  'utility_bill',
  'credit_note',
  'statement',
  'rates_notice',
  'other',
] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export const GST_TREATMENTS = ['taxable', 'gst_free', 'input_taxed', 'unknown'] as const;
export type GstTreatment = (typeof GST_TREATMENTS)[number];

export const PAYMENT_STATUSES = ['paid', 'unpaid', 'partially_paid', 'refunded', 'unknown'] as const;

const cents = z.number().int().nullable();
const text = z.string().nullable();
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .nullable();

export const itemSchema = z.object({
  description: text,
  normalisedDescription: text,
  productCode: text,
  quantity: z.number().nullable(),
  unit: text,
  unitPriceCents: cents,
  discountCents: cents,
  totalCents: cents,
  gstCents: cents,
  gstTreatment: z.enum(GST_TREATMENTS),
  category: z.nativeEnum(EExpenseCategory).nullable(),
  subcategory: text,
  sourcePage: z.number().int().positive().nullable(),
});

export const usageRateSchema = z.object({
  label: text,
  kwh: z.number().nullable(),
  rateCentsPerKwh: z.number().nullable(),
  amountCents: cents,
});

/** Electricity-specific block. Quantities, rates and money are kept apart with explicit units. */
export const electricitySchema = z.object({
  nmi: text,
  billingDays: z.number().int().nullable(),
  totalKwh: z.number().nullable(),
  peakKwh: z.number().nullable(),
  offPeakKwh: z.number().nullable(),
  shoulderKwh: z.number().nullable(),
  dailySupplyChargeCentsPerDay: z.number().nullable(),
  usageRates: z.array(usageRateSchema),
  solarExportKwh: z.number().nullable(),
  feedInTariffCentsPerKwh: z.number().nullable(),
  solarCreditCents: cents,
  demandKw: z.number().nullable(),
  demandChargeCents: cents,
  rebatesCents: cents,
  batteryOrVppCreditCents: cents,
});

export const evidenceSchema = z.object({
  field: z.string(),
  text: z.string(),
  page: z.number().int().positive().nullable(),
  basis: z.enum(['observed', 'inferred']),
});

export const extractionSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  documentType: z.enum(DOCUMENT_TYPES),
  country: text,
  currency: text,
  merchant: z.object({
    name: text,
    legalName: text,
    abn: text,
    acn: text,
    address: text,
    suburb: text,
    state: text,
    postcode: text,
    storeNumber: text,
  }),
  buyer: z.object({ name: text, abn: text }),
  invoice: z.object({
    invoiceNumber: text,
    receiptNumber: text,
    issueDate: isoDate,
    dueDate: isoDate,
    purchaseTime: text,
    billingPeriodStart: isoDate,
    billingPeriodEnd: isoDate,
  }),
  payment: z.object({
    paymentMethod: text,
    paymentStatus: z.enum(PAYMENT_STATUSES),
    cardLastFour: text,
    bpayBillerCode: text,
    bpayReference: text,
  }),
  totals: z.object({
    subtotalExcludingGstCents: cents,
    gstCents: cents,
    totalIncludingGstCents: cents,
    discountCents: cents,
    surchargeCents: cents,
    roundingCents: cents,
    amountPaidCents: cents,
    amountDueCents: cents,
    previousBalanceCents: cents,
  }),
  /** Whether the document labels itself a tax invoice (observed, not a compliance ruling). */
  statesTaxInvoice: z.boolean().nullable(),
  /** Whether line prices include GST. null = not stated. */
  pricesIncludeGst: z.boolean().nullable(),
  items: z.array(itemSchema),
  category: z.nativeEnum(EExpenseCategory).nullable(),
  subcategory: text,
  summary: text,
  electricity: electricitySchema.nullable(),
  warnings: z.array(z.string()),
  missingFields: z.array(z.string()),
  fieldEvidence: z.array(evidenceSchema),
  requiresReview: z.boolean(),
});

export type Extraction = z.infer<typeof extractionSchema>;
export type ExtractionItem = z.infer<typeof itemSchema>;
export type ElectricityDetails = z.infer<typeof electricitySchema>;

/* ─── Model-facing schema ────────────────────────────────────────────────
 * Nova tool schemas support a JSON Schema subset: the top level may only carry
 * type/properties/required, so everything optional is simply left out of
 * `required` and the prompt tells the model to use null.
 */

const S = { type: 'string' };
const N = { type: 'number' };
const B = { type: 'boolean' };
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const described = (type: string, description: string) => ({ type, description });

// `required` makes the model state every key figure explicitly (null when absent)
// instead of silently omitting it. Nova does not enforce types, so null is accepted.
export const MODEL_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    isFinancialDocument: B,
    notFinancialReason: S,
    documentType: { type: 'string', enum: [...DOCUMENT_TYPES] },
    country: described('string', 'ISO 3166 alpha-2, only if evidenced, else null'),
    currency: described('string', 'ISO 4217. Needs evidence beyond a $ sign, e.g. an ABN, GST wording or a .com.au address. Else null'),
    merchant: obj(
      {
        name: described('string', 'Trading name as printed, without the branch or suburb'),
        legalName: S,
        abn: described('string', 'Australian Business Number as printed, or null'),
        acn: S,
        address: S,
        suburb: described('string', 'Store suburb or branch, if printed'),
        state: S,
        postcode: S,
        storeNumber: S,
      },
      ['name', 'abn']
    ),
    buyer: obj({ name: S, abn: S }),
    invoice: obj(
      {
        invoiceNumber: S,
        receiptNumber: S,
        issueDate: described('string', 'Date of the purchase or invoice, YYYY-MM-DD'),
        dueDate: S,
        purchaseTime: described('string', 'HH:MM 24h'),
        billingPeriodStart: S,
        billingPeriodEnd: S,
      },
      ['issueDate', 'purchaseTime']
    ),
    payment: obj(
      {
        paymentMethod: described('string', 'e.g. Cash, EFTPOS, Visa, or null'),
        paymentStatus: { type: 'string', enum: [...PAYMENT_STATUSES] },
        cardLastFour: S,
        bpayBillerCode: S,
        bpayReference: S,
      },
      ['paymentMethod', 'paymentStatus']
    ),
    totals: {
      type: 'object',
      description: 'Dollar amounts as printed, e.g. 12.50. Negative for credits. null when not printed.',
      properties: {
        totalIncludingGst: described('number', 'The final total charged for this purchase or billing period'),
        gst: described('number', 'GST amount printed on the document'),
        subtotalExcludingGst: described('number', 'Only a GST-exclusive figure (e.g. "Net", "Subtotal ex GST"). A subtotal that includes GST does not belong here'),
        discount: N,
        surcharge: N,
        rounding: described('number', 'Cash rounding adjustment, if printed'),
        amountPaid: described('number', 'Amount tendered or paid'),
        amountDue: described('number', 'Outstanding balance still to pay on a bill or invoice. null on a paid receipt'),
        previousBalance: N,
      },
      required: ['totalIncludingGst', 'gst', 'subtotalExcludingGst', 'rounding', 'amountPaid', 'amountDue'],
    },
    statesTaxInvoice: described('boolean', 'true only if the words "tax invoice" appear'),
    pricesIncludeGst: described('boolean', 'true if line prices include GST, false if GST is added on top, null if not stated'),
    items: {
      type: 'array',
      items: obj(
        {
          description: described('string', 'Product or charge description as printed, without the leading product code'),
          productCode: described('string', 'SKU / PLU / item code printed with the line, if any'),
          quantity: N,
          unit: described('string', 'e.g. kg, L, kWh, each'),
          unitPrice: N,
          discount: N,
          total: described('number', 'Line amount as printed'),
          gst: N,
          gstTreatment: { type: 'string', enum: [...GST_TREATMENTS] },
          page: N,
        },
        ['description', 'total', 'gstTreatment']
      ),
    },
    category: { type: 'string', enum: Object.values(EExpenseCategory) },
    subcategory: S,
    summary: described('string', 'One sentence'),
    electricity: {
      type: 'object',
      description: 'Only for electricity bills',
      properties: {
        nmi: S,
        billingDays: N,
        totalKwh: N,
        peakKwh: N,
        offPeakKwh: N,
        shoulderKwh: N,
        dailySupplyChargeCentsPerDay: N,
        usageRates: { type: 'array', items: obj({ label: S, kwh: N, rateCentsPerKwh: N, amount: N }) },
        solarExportKwh: N,
        feedInTariffCentsPerKwh: N,
        solarCredit: N,
        demandKw: N,
        demandCharge: N,
        rebates: N,
        batteryOrVppCredit: N,
      },
    },
    warnings: { type: 'array', items: S },
    unreadableSections: { type: 'array', items: S },
    fieldEvidence: {
      type: 'array',
      description: 'Verbatim source text for: total, gst, date, abn, merchant',
      items: obj({ field: S, text: S, page: N, basis: { type: 'string', enum: ['observed', 'inferred'] } }, ['field', 'text']),
    },
  },
  required: ['isFinancialDocument', 'documentType', 'currency', 'merchant', 'invoice', 'payment', 'totals', 'statesTaxInvoice', 'pricesIncludeGst', 'items', 'category', 'warnings'],
} as const;

/* ─── Normalisation (untrusted model output → stored contract) ──────────── */

type Raw = Record<string, unknown>;

const isRecord = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);
const record = (value: unknown): Raw => (isRecord(value) ? value : {});

const PLACEHOLDERS = new Set(['', 'null', 'n/a', 'na', 'none', 'unknown', 'not available', 'not provided', '-']);

function str(value: unknown, maxLength = 300): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (PLACEHOLDERS.has(trimmed.toLowerCase())) return null;
  return trimmed.slice(0, maxLength);
}

function numberOrNull(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return parseFloat(value);
  return null;
}

function boolOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

function intOrNull(value: unknown): number | null {
  const n = numberOrNull(value);
  return n !== null && Number.isInteger(n) && n > 0 ? n : null;
}

function stringList(value: unknown, max = 20): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => str(entry, 200))
    .filter((entry): entry is string => entry !== null)
    .slice(0, max);
}

export function normaliseDescription(description: string | null): string | null {
  if (!description) return null;
  const cleaned = description
    .toLowerCase()
    .replace(/[^a-z0-9%.\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || null;
}

function normaliseCategory(value: unknown): EExpenseCategory | null {
  return typeof value === 'string' && (Object.values(EExpenseCategory) as string[]).includes(value)
    ? (value as EExpenseCategory)
    : null;
}

/** Card numbers: keep the last four digits only, whatever the model returned. */
function lastFour(value: unknown): string | null {
  const digits = (str(value) ?? '').replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : null;
}

function normaliseElectricity(value: unknown): ElectricityDetails | null {
  if (!isRecord(value)) return null;
  const details: ElectricityDetails = {
    nmi: str(value.nmi, 20),
    billingDays: intOrNull(value.billingDays),
    totalKwh: numberOrNull(value.totalKwh),
    peakKwh: numberOrNull(value.peakKwh),
    offPeakKwh: numberOrNull(value.offPeakKwh),
    shoulderKwh: numberOrNull(value.shoulderKwh),
    dailySupplyChargeCentsPerDay: numberOrNull(value.dailySupplyChargeCentsPerDay),
    usageRates: (Array.isArray(value.usageRates) ? value.usageRates : []).filter(isRecord).slice(0, 20).map((rate) => ({
      label: str(rate.label, 80),
      kwh: numberOrNull(rate.kwh),
      rateCentsPerKwh: numberOrNull(rate.rateCentsPerKwh),
      amountCents: toCents(rate.amount),
    })),
    solarExportKwh: numberOrNull(value.solarExportKwh),
    feedInTariffCentsPerKwh: numberOrNull(value.feedInTariffCentsPerKwh),
    solarCreditCents: toCents(value.solarCredit),
    demandKw: numberOrNull(value.demandKw),
    demandChargeCents: toCents(value.demandCharge),
    rebatesCents: toCents(value.rebates),
    batteryOrVppCreditCents: toCents(value.batteryOrVppCredit),
  };
  const hasAnything =
    details.usageRates.length > 0 || Object.values(details).some((v) => v !== null && !Array.isArray(v));
  return hasAnything ? details : null;
}

export class NotFinancialDocumentError extends Error {
  constructor(reason?: string | null) {
    super(reason ? `Not a financial document: ${reason}` : 'Not a financial document');
    this.name = 'NotFinancialDocumentError';
  }
}

export class InvalidExtractionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidExtractionError';
  }
}

const CRITICAL_FIELDS: [string, (x: Extraction) => unknown][] = [
  ['merchant.name', (x) => x.merchant.name],
  ['invoice.issueDate', (x) => x.invoice.issueDate],
  ['totals.totalIncludingGstCents', (x) => x.totals.totalIncludingGstCents ?? x.totals.amountDueCents],
];

export function computeMissingFields(extraction: Extraction): string[] {
  return CRITICAL_FIELDS.filter(([, read]) => read(extraction) === null).map(([name]) => name);
}

/**
 * Convert raw model output into a validated Extraction.
 * Throws InvalidExtractionError when the payload is not usable and
 * NotFinancialDocumentError when the model says the upload is not a bill/receipt.
 */
export function normaliseExtraction(rawInput: unknown): Extraction {
  if (!isRecord(rawInput)) throw new InvalidExtractionError('Model output is not a JSON object');
  const raw = rawInput;

  if (raw.isFinancialDocument === false) {
    throw new NotFinancialDocumentError(str(raw.notFinancialReason, 200));
  }

  const merchant = record(raw.merchant);
  const buyer = record(raw.buyer);
  const invoice = record(raw.invoice);
  const payment = record(raw.payment);
  const totals = record(raw.totals);
  const warnings = stringList(raw.warnings);

  const date = (value: unknown, label: string): string | null => {
    const parsed = parseAustralianDate(value);
    if (parsed === null && str(value) !== null) warnings.push(`Could not interpret ${label} "${str(value, 40)}"`);
    return parsed;
  };

  const rawItems = Array.isArray(raw.items) ? raw.items.filter(isRecord).slice(0, 500) : [];
  const items: ExtractionItem[] = rawItems.map((item) => {
    const description = str(item.description);
    return {
      description,
      normalisedDescription: normaliseDescription(description),
      productCode: str(item.productCode, 60),
      quantity: numberOrNull(item.quantity),
      unit: str(item.unit, 20),
      unitPriceCents: toCents(item.unitPrice),
      discountCents: toCents(item.discount),
      totalCents: toCents(item.total),
      gstCents: toCents(item.gst),
      gstTreatment: oneOf(item.gstTreatment, GST_TREATMENTS, 'unknown'),
      category: null,
      subcategory: null,
      sourcePage: intOrNull(item.page),
    };
  });

  for (const section of stringList(raw.unreadableSections)) warnings.push(`Unreadable: ${section}`);

  const candidate: Extraction = {
    schemaVersion: SCHEMA_VERSION,
    documentType: oneOf(raw.documentType, DOCUMENT_TYPES, 'other'),
    country: str(raw.country, 2)?.toUpperCase() ?? null,
    currency: str(raw.currency, 3)?.toUpperCase() ?? null,
    merchant: {
      name: str(merchant.name, 200),
      legalName: str(merchant.legalName, 200),
      abn: normaliseAbn(str(merchant.abn, 30)) ?? str(merchant.abn, 30),
      acn: normaliseAbn(str(merchant.acn, 30)) ?? str(merchant.acn, 30),
      address: str(merchant.address, 400),
      suburb: str(merchant.suburb, 80),
      state: str(merchant.state, 10)?.toUpperCase() ?? null,
      postcode: str(merchant.postcode, 10),
      storeNumber: str(merchant.storeNumber, 30),
    },
    buyer: { name: str(buyer.name, 200), abn: normaliseAbn(str(buyer.abn, 30)) ?? str(buyer.abn, 30) },
    invoice: {
      invoiceNumber: str(invoice.invoiceNumber, 80),
      receiptNumber: str(invoice.receiptNumber, 80),
      issueDate: date(invoice.issueDate, 'issue date'),
      dueDate: date(invoice.dueDate, 'due date'),
      purchaseTime: parseTime(invoice.purchaseTime),
      billingPeriodStart: date(invoice.billingPeriodStart, 'billing period start'),
      billingPeriodEnd: date(invoice.billingPeriodEnd, 'billing period end'),
    },
    payment: {
      paymentMethod: str(payment.paymentMethod, 50),
      paymentStatus: oneOf(payment.paymentStatus, PAYMENT_STATUSES, 'unknown'),
      cardLastFour: lastFour(payment.cardLastFour),
      bpayBillerCode: str(payment.bpayBillerCode, 20),
      bpayReference: str(payment.bpayReference, 40),
    },
    totals: {
      subtotalExcludingGstCents: toCents(totals.subtotalExcludingGst),
      gstCents: toCents(totals.gst),
      totalIncludingGstCents: toCents(totals.totalIncludingGst),
      discountCents: toCents(totals.discount),
      surchargeCents: toCents(totals.surcharge),
      roundingCents: toCents(totals.rounding),
      amountPaidCents: toCents(totals.amountPaid),
      amountDueCents: toCents(totals.amountDue),
      previousBalanceCents: toCents(totals.previousBalance),
    },
    statesTaxInvoice: boolOrNull(raw.statesTaxInvoice),
    pricesIncludeGst: boolOrNull(raw.pricesIncludeGst),
    items,
    category: normaliseCategory(raw.category),
    subcategory: str(raw.subcategory, 80),
    summary: str(raw.summary, 300),
    electricity: normaliseElectricity(raw.electricity),
    warnings: warnings.slice(0, 30),
    missingFields: [],
    fieldEvidence: (Array.isArray(raw.fieldEvidence) ? raw.fieldEvidence : [])
      .filter(isRecord)
      .map((entry) => ({
        field: str(entry.field, 60),
        text: str(entry.text, 200),
        page: intOrNull(entry.page),
        basis: oneOf(entry.basis, ['observed', 'inferred'] as const, 'observed'),
      }))
      .filter((entry): entry is Extraction['fieldEvidence'][number] => entry.field !== null && entry.text !== null)
      .slice(0, 20),
    requiresReview: false,
  };

  // The model sometimes quotes the ABN as evidence without filling the field. The quote is
  // text it read off the document, so a checksum-valid number there is safe to use.
  if (!candidate.merchant.abn) {
    const quoted = candidate.fieldEvidence.find((entry) => /abn/i.test(entry.field))?.text.replace(/\D/g, '');
    if (quoted && isValidAbn(quoted)) candidate.merchant.abn = quoted;
  }

  candidate.missingFields = computeMissingFields(candidate);

  const result = extractionSchema.safeParse(candidate);
  if (!result.success) {
    throw new InvalidExtractionError(`Extraction failed schema validation: ${result.error.issues[0]?.path.join('.')}`);
  }
  return result.data;
}
