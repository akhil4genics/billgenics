/**
 * Client-side helpers for the document-processing pages (/bills/receipts, /bills/insights).
 * Types mirror the backend contract in backend/src/lib/receipts/schema.ts,
 * validation.ts and models/ReceiptDocument.ts. Document money is integer cents;
 * expense analytics (built from saved Bills) are dollars.
 */
import { apiUrl, authBearerHeader, authHeaders } from '@/lib/api';
import { EDocumentStatus, EExpenseCategory, EXPENSE_CATEGORY_LABELS } from '@backend/shared/types';

/* ─── Contract types ─────────────────────────────────────────────────────── */

export type GstTreatment = 'taxable' | 'gst_free' | 'input_taxed' | 'unknown';

export interface ExtractionItem {
  description: string | null;
  normalisedDescription: string | null;
  productCode: string | null;
  quantity: number | null;
  unit: string | null;
  unitPriceCents: number | null;
  discountCents: number | null;
  totalCents: number | null;
  gstCents: number | null;
  gstTreatment: GstTreatment;
  category: EExpenseCategory | null;
  subcategory: string | null;
  sourcePage: number | null;
}

export interface ElectricityDetails {
  nmi: string | null;
  billingDays: number | null;
  totalKwh: number | null;
  peakKwh: number | null;
  offPeakKwh: number | null;
  shoulderKwh: number | null;
  dailySupplyChargeCentsPerDay: number | null;
  usageRates: { label: string | null; kwh: number | null; rateCentsPerKwh: number | null; amountCents: number | null }[];
  solarExportKwh: number | null;
  feedInTariffCentsPerKwh: number | null;
  solarCreditCents: number | null;
  demandKw: number | null;
  demandChargeCents: number | null;
  rebatesCents: number | null;
  batteryOrVppCreditCents: number | null;
}

export interface ElectricityMetrics {
  billingDays: number | null;
  totalKwh: number | null;
  averageDailyKwh: number | null;
  averageDailyCostCents: number | null;
  effectiveCentsPerKwh: number | null;
  solarExportKwh: number | null;
}

export interface ExtractionMerchant {
  name: string | null;
  legalName: string | null;
  abn: string | null;
  acn: string | null;
  address: string | null;
  suburb: string | null;
  state: string | null;
  postcode: string | null;
  storeNumber: string | null;
}

export interface ExtractionInvoice {
  invoiceNumber: string | null;
  receiptNumber: string | null;
  issueDate: string | null;
  dueDate: string | null;
  purchaseTime: string | null;
  billingPeriodStart: string | null;
  billingPeriodEnd: string | null;
}

export interface ExtractionTotals {
  subtotalExcludingGstCents: number | null;
  gstCents: number | null;
  totalIncludingGstCents: number | null;
  discountCents: number | null;
  surchargeCents: number | null;
  roundingCents: number | null;
  amountPaidCents: number | null;
  amountDueCents: number | null;
  previousBalanceCents: number | null;
}

export interface Extraction {
  schemaVersion: string;
  documentType: string;
  country: string | null;
  currency: string | null;
  merchant: ExtractionMerchant;
  buyer: { name: string | null; abn: string | null };
  invoice: ExtractionInvoice;
  payment: {
    paymentMethod: string | null;
    paymentStatus: string;
    cardLastFour: string | null;
    bpayBillerCode: string | null;
    bpayReference: string | null;
  };
  totals: ExtractionTotals;
  statesTaxInvoice: boolean | null;
  pricesIncludeGst: boolean | null;
  items: ExtractionItem[];
  category: EExpenseCategory | null;
  subcategory: string | null;
  summary: string | null;
  electricity: ElectricityDetails | null;
  warnings: string[];
  missingFields: string[];
  fieldEvidence: { field: string; text: string; page: number | null; basis: 'observed' | 'inferred' }[];
  requiresReview: boolean;
}

export interface ValidationIssue {
  code: string;
  message: string;
  field?: string;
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
  gstBasis: 'line_items' | 'fully_taxable' | 'no_gst' | 'undetermined';
  taxInvoice: {
    band: 'under_82_50' | 'standard' | 'over_1000' | 'unknown';
    present: string[];
    missing: string[];
    indicatorsComplete: boolean | null;
    disclaimer: string;
  };
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  requiresReview: boolean;
}

export interface DocumentFailure {
  code: string;
  message: string;
  retryable: boolean;
  at?: string;
}

export interface DocumentDuplicate {
  kind: 'confirmed' | 'possible';
  reason: string;
  ofDocumentId?: string;
  ofBillId?: string;
}

/** Row shape of GET /api/receipts (a projection — most fields may be absent). */
export interface DocumentListItem {
  _id: string;
  status: EDocumentStatus;
  source?: { originalFilename?: string; detectedType?: string; pageCount?: number };
  failure?: DocumentFailure | null;
  duplicate?: DocumentDuplicate | null;
  billId?: string | null;
  createdAt: string;
  completedAt?: string;
  reviewedAt?: string | null;
  current?: {
    merchant?: { name?: string | null };
    invoice?: { issueDate?: string | null };
    totals?: { totalIncludingGstCents?: number | null; amountDueCents?: number | null; gstCents?: number | null };
    category?: EExpenseCategory | null;
    documentType?: string;
  } | null;
  validation?: { status?: 'passed' | 'needs_review'; errors?: ValidationIssue[]; warnings?: ValidationIssue[] } | null;
  enrichment?: { merchantCanonicalName?: string | null } | null;
}

/** GET /api/receipts/:id. PATCH and confirm return the same shape without `previewUrl`. */
export interface ReceiptDocumentDetail {
  _id: string;
  status: EDocumentStatus;
  source: {
    originalFilename?: string;
    declaredContentType?: string;
    detectedType?: string;
    sizeBytes?: number;
    pageCount?: number;
  };
  failure?: DocumentFailure | null;
  extraction?: Extraction | null;
  current?: Extraction | null;
  correctedFields: string[];
  validation?: ValidationResult | null;
  enrichment?: {
    merchantKey?: string | null;
    merchantCanonicalName?: string | null;
    merchantSource?: string | null;
    category?: string;
    categorySource?: string;
    electricity?: ElectricityMetrics | null;
    notes?: string[];
  } | null;
  duplicate?: DocumentDuplicate | null;
  billId?: string | null;
  businessExpenseConfirmed: boolean;
  reviewedAt?: string | null;
  createdAt: string;
  completedAt?: string;
  previewUrl?: string | null;
}

/** GET /api/receipts/:id/status and the 202 bodies of confirm-upload / reprocess. */
export interface DocumentStatusInfo {
  status: EDocumentStatus;
  failure?: DocumentFailure | null;
  billId?: string | null;
}

export interface ProcessingUsage {
  enabled: boolean;
  period: string;
  limit: number;
  used: number;
  remaining: number;
  maxFileSizeBytes: number;
  maxPages: number;
}

/* ─── Status ─────────────────────────────────────────────────────────────── */

export const PROCESSING_STATUSES: EDocumentStatus[] = [
  EDocumentStatus.UPLOADED,
  EDocumentStatus.QUEUED,
  EDocumentStatus.PREPROCESSING,
  EDocumentStatus.EXTRACTING,
  EDocumentStatus.VALIDATING,
];

export const REVIEWABLE_STATUSES: EDocumentStatus[] = [
  EDocumentStatus.COMPLETED,
  EDocumentStatus.NEEDS_REVIEW,
  EDocumentStatus.DUPLICATE,
];

/** An upload URL lives for five minutes; an UPLOADED record older than this was abandoned, not in flight. */
const UPLOAD_GRACE_MS = 10 * 60 * 1000;

/** Whether a document is still moving through the pipeline and worth polling. */
export function isInFlight(status: EDocumentStatus, createdAt?: string): boolean {
  if (status === EDocumentStatus.UPLOADED) {
    return !!createdAt && Date.now() - new Date(createdAt).getTime() < UPLOAD_GRACE_MS;
  }
  return PROCESSING_STATUSES.includes(status);
}

export const STATUS_META: Record<EDocumentStatus, { label: string; className: string }> = {
  [EDocumentStatus.UPLOADED]: { label: 'Uploading', className: 'bg-gray-500/10 text-muted' },
  [EDocumentStatus.QUEUED]: { label: 'Queued', className: 'bg-blue-500/10 text-blue-600' },
  [EDocumentStatus.PREPROCESSING]: { label: 'Preparing', className: 'bg-blue-500/10 text-blue-600' },
  [EDocumentStatus.EXTRACTING]: { label: 'Reading', className: 'bg-blue-500/10 text-blue-600' },
  [EDocumentStatus.VALIDATING]: { label: 'Checking', className: 'bg-blue-500/10 text-blue-600' },
  [EDocumentStatus.COMPLETED]: { label: 'Processed', className: 'bg-green-500/10 text-green-600' },
  [EDocumentStatus.NEEDS_REVIEW]: { label: 'Needs review', className: 'bg-amber-500/10 text-amber-600' },
  [EDocumentStatus.DUPLICATE]: { label: 'Possible duplicate', className: 'bg-orange-500/10 text-orange-600' },
  [EDocumentStatus.FAILED]: { label: 'Failed', className: 'bg-red-500/10 text-red-500' },
};

/** Badge text and colour for a document, refining the raw status where the record says more. */
export function describeStatus(document: {
  status: EDocumentStatus;
  createdAt?: string;
  duplicate?: Pick<DocumentDuplicate, 'kind'> | null;
}): { label: string; className: string } {
  const meta = STATUS_META[document.status] ?? { label: document.status, className: 'bg-gray-500/10 text-muted' };
  if (document.status === EDocumentStatus.UPLOADED && !isInFlight(document.status, document.createdAt)) {
    return { label: 'Upload incomplete', className: meta.className };
  }
  if (document.status === EDocumentStatus.DUPLICATE && document.duplicate?.kind === 'confirmed') {
    return { label: 'Duplicate', className: meta.className };
  }
  return meta;
}

export const DOCUMENT_TYPE_LABELS: Record<string, string> = {
  receipt: 'Receipt',
  tax_invoice: 'Tax invoice',
  invoice: 'Invoice',
  utility_bill: 'Utility bill',
  credit_note: 'Credit note',
  statement: 'Statement',
  rates_notice: 'Rates notice',
  other: 'Other document',
};

export const GST_TREATMENT_LABELS: Record<GstTreatment, string> = {
  taxable: 'Taxable',
  gst_free: 'GST-free',
  input_taxed: 'Input taxed',
  unknown: 'Unknown',
};

export const DUPLICATE_REASON_LABELS: Record<string, string> = {
  identical_file: 'This is the same file as a document you already uploaded.',
  same_document_number: 'Same seller, document number and total as an earlier document.',
  same_purchase: 'Same seller, date, time, items and total as an earlier document.',
  same_merchant_date_total: 'Same seller, date and total as an earlier document. It may be a separate purchase.',
};

export function expenseCategoryLabel(category?: string | null): string {
  if (!category) return 'Uncategorised';
  return EXPENSE_CATEGORY_LABELS[category as EExpenseCategory] ?? category;
}

/* ─── Formatting (Australian) ────────────────────────────────────────────── */

const AUD = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' });

/** Integer cents → "$12.50". Null/undefined → em dash. */
export function formatCents(cents: number | null | undefined): string {
  return cents === null || cents === undefined ? '—' : AUD.format(cents / 100);
}

/** Dollars (as stored on Bills) → "$12.50". */
export function formatDollars(dollars: number | null | undefined): string {
  return dollars === null || dollars === undefined ? '—' : AUD.format(dollars);
}

/** "YYYY-MM-DD" or an ISO timestamp → "DD/MM/YYYY". */
export function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  const plain = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (plain) return `${plain[3]}/${plain[2]}/${plain[1]}`;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('en-AU', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

/** Signed percentage, e.g. "+12.5%". Null when there is nothing to compare against. */
export function formatPct(pct: number | null | undefined): string | null {
  if (pct === null || pct === undefined) return null;
  return `${pct > 0 ? '+' : ''}${pct.toLocaleString('en-AU', { maximumFractionDigits: 1 })}%`;
}

export function formatFileSize(bytes: number): string {
  return bytes >= 1048576 ? `${Math.round(bytes / 1048576)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Cents → the plain "12.50" a number input expects. */
export function centsToInput(cents: number | null | undefined): string {
  return cents === null || cents === undefined ? '' : (cents / 100).toFixed(2);
}

/**
 * A dollars string typed by the user → integer cents. Blank → null.
 * Returns undefined when the text is not a valid amount.
 */
export function inputToCents(value: string): number | null | undefined {
  const trimmed = value.trim().replace(/[$,\s]/g, '');
  if (trimmed === '') return null;
  if (!/^-?\d+(\.\d{1,2})?$/.test(trimmed)) return undefined;
  return Math.round(parseFloat(trimmed) * 100);
}

/* ─── API ────────────────────────────────────────────────────────────────── */

/** An error from the backend's `{ error, code, details? }` shape. */
export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Where the server message alone would not tell the user what to do next. */
const CODE_MESSAGES: Record<string, string> = {
  RECEIPT_AI_DISABLED: 'Document processing is currently unavailable. Please try again later.',
  FILE_NOT_UPLOADED: 'The file did not finish uploading. Please try again.',
  NOT_FOUND: 'Document not found.',
  ACCOUNT_NOT_FOUND: 'This account no longer exists. Please sign in again.',
};

async function toApiError(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => null)) as { error?: string; code?: string; details?: unknown } | null;
  const code = body?.code;
  let message = (code && CODE_MESSAGES[code]) || body?.error || `Request failed (${res.status})`;
  // Zod issues carry the specific reason, e.g. "Unsupported file type".
  if (code === 'VALIDATION_FAILED' && Array.isArray(body?.details)) {
    const first = body.details[0] as { message?: unknown; path?: unknown } | undefined;
    if (typeof first?.message === 'string') {
      const path = Array.isArray(first.path) && first.path.length > 0 ? `${first.path.join('.')}: ` : '';
      message = `${path}${first.message}`;
    }
  }
  return new ApiError(message, res.status, code, body?.details);
}

/** Authenticated JSON call. Resolves to the response's `data`; throws ApiError otherwise. */
export async function apiRequest<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const headers = await authHeaders();
  const res = await fetch(`${apiUrl()}${path}`, {
    method: init.method ?? 'GET',
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  if (!res.ok) throw await toApiError(res);
  const json = (await res.json().catch(() => null)) as { data?: T } | null;
  return json?.data as T;
}

/** Authenticated download (CSV export). Returns the blob and the server-suggested filename, if any. */
export async function apiDownload(path: string): Promise<{ blob: Blob; filename: string | null }> {
  const headers = await authBearerHeader();
  const res = await fetch(`${apiUrl()}${path}`, { headers });
  if (!res.ok) throw await toApiError(res);
  const disposition = res.headers.get('Content-Disposition') ?? '';
  const filename = /filename="?([^";]+)"?/.exec(disposition)?.[1] ?? null;
  return { blob: await res.blob(), filename };
}

export function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

/* ─── Upload ─────────────────────────────────────────────────────────────── */

export const ACCEPTED_UPLOAD_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf'];
export const UPLOAD_ACCEPT_ATTR = `${ACCEPTED_UPLOAD_TYPES.join(',')},.jpg,.jpeg,.png,.webp,.heic,.heif,.pdf`;

const EXTENSION_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  pdf: 'application/pdf',
};

/** Browsers often report HEIC files with an empty type, so fall back to the extension. */
export function resolveContentType(file: File): string | null {
  if (ACCEPTED_UPLOAD_TYPES.includes(file.type)) return file.type;
  const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
  return EXTENSION_TYPES[extension] ?? null;
}

/**
 * The three-step browser flow: ask for an upload URL, PUT the file to storage, confirm.
 * `onStage` reports progress for the UI.
 */
export async function uploadDocument(
  file: File,
  contentType: string,
  onStage: (stage: 'uploading' | 'confirming') => void
): Promise<{ documentId: string } & DocumentStatusInfo> {
  const created = await apiRequest<{ documentId: string; uploadUrl: string; contentType: string }>('/api/receipts/upload-url', {
    method: 'POST',
    body: { filename: file.name.slice(0, 200), contentType, size: file.size },
  });

  onStage('uploading');
  try {
    const put = await fetch(created.uploadUrl, { method: 'PUT', headers: { 'Content-Type': created.contentType }, body: file });
    if (!put.ok) throw new Error(`Storage responded ${put.status}`);
  } catch {
    // Nothing was stored: remove the empty record so it does not linger in the list or count towards the limit.
    await apiRequest(`/api/receipts/${created.documentId}`, { method: 'DELETE' }).catch(() => undefined);
    throw new ApiError('The file could not be uploaded. Check your connection and try again.', 0, 'UPLOAD_FAILED');
  }

  onStage('confirming');
  const confirmed = await apiRequest<{ documentId: string } & DocumentStatusInfo>('/api/receipts', {
    method: 'POST',
    body: { documentId: created.documentId },
  });
  return { ...confirmed, documentId: created.documentId };
}
