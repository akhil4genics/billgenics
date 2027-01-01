'use client';

import { useSession } from 'next-auth/react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMemo, useState, type ReactNode } from 'react';
import toast from 'react-hot-toast';
import { AlertTriangle, ArrowLeft, Check, ExternalLink, FileText, Loader2, Minus, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { AppHeader } from '@/components/AppHeader';
import { useConfirm } from '@/components/ConfirmDialog';
import {
  ApiError,
  DOCUMENT_TYPE_LABELS,
  DUPLICATE_REASON_LABELS,
  GST_TREATMENT_LABELS,
  REVIEWABLE_STATUSES,
  apiRequest,
  centsToInput,
  describeStatus,
  errorMessage,
  expenseCategoryLabel,
  formatCents,
  formatDate,
  inputToCents,
  isInFlight,
  type DocumentStatusInfo,
  type Extraction,
  type ExtractionInvoice,
  type ExtractionMerchant,
  type ExtractionTotals,
  type GstTreatment,
  type ReceiptDocumentDetail,
  type ValidationIssue,
} from '@/lib/receipts';
import { useApiData } from '@/lib/useApiData';
import { useDocumentPolling } from '@/lib/useDocumentPolling';
import { EDocumentStatus, EExpenseCategory, EXPENSE_CATEGORY_LABELS } from '@backend/shared/types';

/* ─── Editable fields (exactly what PATCH /api/receipts/:id accepts) ─────── */

type MerchantField = 'name' | 'abn' | 'address' | 'suburb' | 'state' | 'postcode';
type InvoiceField = 'invoiceNumber' | 'receiptNumber' | 'issueDate' | 'dueDate';
type TotalField = keyof ExtractionTotals;

const MERCHANT_FIELDS: { key: MerchantField; label: string; wide?: boolean }[] = [
  { key: 'name', label: 'Merchant name' },
  { key: 'abn', label: 'ABN' },
  { key: 'address', label: 'Address', wide: true },
  { key: 'suburb', label: 'Suburb' },
  { key: 'state', label: 'State' },
  { key: 'postcode', label: 'Postcode' },
];

const INVOICE_FIELDS: { key: InvoiceField; label: string; date?: boolean }[] = [
  { key: 'issueDate', label: 'Document date', date: true },
  { key: 'dueDate', label: 'Due date', date: true },
  { key: 'invoiceNumber', label: 'Invoice number' },
  { key: 'receiptNumber', label: 'Receipt number' },
];

const TOTAL_FIELDS: { key: TotalField; label: string }[] = [
  { key: 'subtotalExcludingGstCents', label: 'Subtotal (excluding GST)' },
  { key: 'gstCents', label: 'GST (as printed)' },
  { key: 'totalIncludingGstCents', label: 'Total (including GST)' },
  { key: 'discountCents', label: 'Discount' },
  { key: 'surchargeCents', label: 'Surcharge' },
  { key: 'roundingCents', label: 'Rounding' },
  { key: 'amountPaidCents', label: 'Amount paid' },
  { key: 'amountDueCents', label: 'Amount due' },
  { key: 'previousBalanceCents', label: 'Previous balance' },
];

const FIELD_LABELS: Record<string, string> = {
  ...Object.fromEntries(MERCHANT_FIELDS.map((f) => [`merchant.${f.key}`, f.label])),
  ...Object.fromEntries(INVOICE_FIELDS.map((f) => [`invoice.${f.key}`, f.label])),
  ...Object.fromEntries(TOTAL_FIELDS.map((f) => [`totals.${f.key}`, f.label])),
  'merchant.acn': 'ACN',
  'invoice.billingPeriodStart': 'Billing period',
  'payment.paymentMethod': 'Payment method',
  totals: 'Totals',
  items: 'Line items',
  currency: 'Currency',
  electricity: 'Electricity details',
  category: 'Category',
};

function fieldLabel(field?: string): string | null {
  if (!field) return null;
  const line = /^items\.(\d+)$/.exec(field);
  if (line) return `Line ${Number(line[1]) + 1}`;
  return FIELD_LABELS[field] ?? null;
}

interface ItemForm {
  description: string;
  quantity: string;
  unit: string;
  unitPrice: string;
  discount: string;
  total: string;
  gst: string;
  gstTreatment: GstTreatment;
  category: string;
  productCode: string;
}

interface FormState {
  merchant: Record<MerchantField, string>;
  invoice: Record<InvoiceField, string>;
  paymentMethod: string;
  totals: Record<TotalField, string>;
  items: ItemForm[];
  category: string;
}

const BLANK_ITEM: ItemForm = {
  description: '', quantity: '', unit: '', unitPrice: '', discount: '', total: '', gst: '', gstTreatment: 'unknown', category: '', productCode: '',
};

function buildForm(current: Extraction): FormState {
  return {
    merchant: Object.fromEntries(MERCHANT_FIELDS.map((f) => [f.key, current.merchant[f.key] ?? ''])) as Record<MerchantField, string>,
    invoice: Object.fromEntries(INVOICE_FIELDS.map((f) => [f.key, current.invoice[f.key] ?? ''])) as Record<InvoiceField, string>,
    paymentMethod: current.payment.paymentMethod ?? '',
    totals: Object.fromEntries(TOTAL_FIELDS.map((f) => [f.key, centsToInput(current.totals[f.key])])) as Record<TotalField, string>,
    items: current.items.map((item) => ({
      description: item.description ?? '',
      quantity: item.quantity === null ? '' : String(item.quantity),
      unit: item.unit ?? '',
      unitPrice: centsToInput(item.unitPriceCents),
      discount: centsToInput(item.discountCents),
      total: centsToInput(item.totalCents),
      gst: centsToInput(item.gstCents),
      gstTreatment: item.gstTreatment,
      category: item.category ?? '',
      productCode: item.productCode ?? '',
    })),
    category: current.category ?? '',
  };
}

const textOrNull = (value: string) => value.trim() || null;

/**
 * Turns the form (dollars, text) into a PATCH body (cents, nulls) holding only what the user changed.
 * Untouched sections are left out so the server keeps what it has.
 */
function buildPatch(form: FormState, initial: FormState): { patch: Record<string, unknown> } | { error: string } {
  const patch: Record<string, unknown> = {};

  const merchant: Record<string, string | null> = {};
  for (const { key } of MERCHANT_FIELDS) {
    if (form.merchant[key].trim() !== initial.merchant[key].trim()) merchant[key] = textOrNull(form.merchant[key]);
  }
  if (Object.keys(merchant).length > 0) patch.merchant = merchant;

  const invoice: Record<string, string | null> = {};
  for (const { key } of INVOICE_FIELDS) {
    if (form.invoice[key].trim() !== initial.invoice[key].trim()) invoice[key] = textOrNull(form.invoice[key]);
  }
  if (Object.keys(invoice).length > 0) patch.invoice = invoice;

  if (form.paymentMethod.trim() !== initial.paymentMethod.trim()) patch.payment = { paymentMethod: textOrNull(form.paymentMethod) };

  const totals: Record<string, number | null> = {};
  for (const { key, label } of TOTAL_FIELDS) {
    if (form.totals[key].trim() === initial.totals[key].trim()) continue;
    const cents = inputToCents(form.totals[key]);
    if (cents === undefined) return { error: `${label}: enter a dollar amount such as 12.50, or leave it blank` };
    totals[key] = cents;
  }
  if (Object.keys(totals).length > 0) patch.totals = totals;

  if (JSON.stringify(form.items) !== JSON.stringify(initial.items)) {
    const items = [];
    for (const [index, item] of form.items.entries()) {
      const line = `Line ${index + 1}`;
      if (!item.description.trim()) return { error: `${line}: a description is required` };
      const quantityText = item.quantity.trim();
      const quantity = quantityText === '' ? null : Number(quantityText);
      if (quantity !== null && !Number.isFinite(quantity)) return { error: `${line}: quantity must be a number` };
      const amounts: Record<string, number | null> = {};
      for (const [field, label] of [['unitPrice', 'unit price'], ['discount', 'discount'], ['total', 'total'], ['gst', 'GST']] as const) {
        const cents = inputToCents(item[field]);
        if (cents === undefined) return { error: `${line}: ${label} must be a dollar amount such as 12.50, or blank` };
        amounts[field] = cents;
      }
      items.push({
        description: item.description.trim(),
        quantity,
        unit: textOrNull(item.unit),
        unitPriceCents: amounts.unitPrice,
        discountCents: amounts.discount,
        totalCents: amounts.total,
        gstCents: amounts.gst,
        gstTreatment: item.gstTreatment,
        category: item.category || null,
        productCode: textOrNull(item.productCode),
      });
    }
    patch.items = items;
  }

  if (form.category && form.category !== initial.category) patch.category = form.category;
  return { patch };
}

/* ─── Provenance ─────────────────────────────────────────────────────────── */

type Provenance = 'ai' | 'calculated' | 'corrected' | 'missing' | 'notFound' | 'unresolved' | 'suggested' | 'confirmed';

const PROVENANCE: Record<Provenance, { label: string; className: string; hint: string }> = {
  ai: { label: 'AI-extracted', className: 'bg-blue-500/10 text-blue-600', hint: 'Read from the document by AI. Not checked by a person.' },
  calculated: { label: 'Calculated', className: 'bg-purple-500/10 text-purple-600', hint: 'Worked out by BillGenics from the extracted values. Not printed on the document.' },
  corrected: { label: 'You corrected', className: 'bg-primary/10 text-primary', hint: 'You changed this value from what the AI read.' },
  missing: { label: 'Missing', className: 'bg-red-500/10 text-red-500', hint: 'Required before this can be saved as a bill.' },
  notFound: { label: 'Not found', className: 'bg-gray-500/10 text-muted', hint: 'Not found on the document.' },
  unresolved: { label: 'Needs checking', className: 'bg-amber-500/10 text-amber-600', hint: 'A check on this value did not pass.' },
  suggested: { label: 'Suggestion', className: 'bg-amber-500/10 text-amber-600', hint: 'A suggestion only, until you confirm it.' },
  confirmed: { label: 'You confirmed', className: 'bg-primary/10 text-primary', hint: 'You confirmed this.' },
};

function ProvenanceBadge({ kind, label }: { kind: Provenance; label?: string }) {
  const meta = PROVENANCE[kind];
  return (
    <span title={meta.hint} className={`inline-flex shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${meta.className}`}>
      {label ?? meta.label}
    </span>
  );
}

const CATEGORY_SOURCE_TEXT: Record<string, string> = {
  model: 'Suggested by AI from the document.',
  merchant_registry: 'Suggested from the merchant (calculated, not from the document).',
  keyword: 'Suggested from keywords in the document (calculated).',
  user_preference: 'Suggested from the category you chose for this merchant before.',
  default: 'No category could be suggested, so this defaults to Other.',
};

const GST_BASIS_TEXT: Record<string, string> = {
  line_items: 'Calculated from the line items marked taxable.',
  fully_taxable: 'Calculated as one-eleventh of the total (the whole sale is taxable).',
  no_gst: 'No taxable items were found, so no GST is expected.',
  undetermined: 'Could not be calculated: the taxable share of this sale is unknown.',
};

const TAX_INVOICE_BANDS: Record<string, string> = {
  under_82_50: 'Total is under $82.50',
  standard: 'Total is $82.50 or more',
  over_1000: "Total is $1,000 or more (buyer's identity or ABN is also expected)",
  unknown: 'Total is unknown',
};

/* ─── Small layout pieces ────────────────────────────────────────────────── */

const inputClass = 'mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground';

function Section({ title, badge, action, children }: { title: string; badge?: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section className='rounded-xl border border-border bg-card'>
      <div className='flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3'>
        <div className='flex flex-wrap items-center gap-2'>
          <h2 className='font-semibold text-foreground'>{title}</h2>
          {badge}
        </div>
        {action}
      </div>
      <div className='p-4'>{children}</div>
    </section>
  );
}

function Value({ label, badges, wide, children }: { label: string; badges?: ReactNode; wide?: boolean; children: ReactNode }) {
  return (
    <div className={wide ? 'sm:col-span-2' : undefined}>
      <dt className='text-xs text-muted'>{label}</dt>
      <dd className='mt-0.5 flex flex-wrap items-center gap-1.5'>
        <span className='min-w-0 break-words text-sm text-foreground'>{children}</span>
        {badges}
      </dd>
    </div>
  );
}

function CheckRow({ label, result }: { label: string; result: boolean | null }) {
  return (
    <li className='flex items-center gap-2 text-sm'>
      {result === true ? (
        <Check className='h-4 w-4 shrink-0 text-muted' aria-hidden />
      ) : result === false ? (
        <X className='h-4 w-4 shrink-0 text-red-500' aria-hidden />
      ) : (
        <Minus className='h-4 w-4 shrink-0 text-muted' aria-hidden />
      )}
      <span className='text-foreground'>{label}:</span>
      <span className={result === false ? 'text-red-500' : 'text-muted'}>{result === true ? 'adds up' : result === false ? 'does not add up' : 'could not be checked'}</span>
    </li>
  );
}

function IssueList({ title, issues, tone }: { title: string; issues: ValidationIssue[]; tone: 'error' | 'warning' }) {
  if (issues.length === 0) return null;
  const colours = tone === 'error' ? 'border-red-500/30 bg-red-500/5' : 'border-amber-500/30 bg-amber-500/5';
  return (
    <div className={`rounded-xl border p-4 ${colours}`}>
      <p className='flex items-center gap-2 text-sm font-semibold text-foreground'>
        <AlertTriangle className={`h-4 w-4 ${tone === 'error' ? 'text-red-500' : 'text-amber-600'}`} aria-hidden />
        {title}
      </p>
      <ul className='mt-2 space-y-1 text-sm text-foreground'>
        {issues.map((issue, index) => {
          const label = fieldLabel(issue.field);
          return (
            <li key={`${issue.code}-${index}`}>
              {label && <span className='font-medium'>{label}: </span>}
              {issue.message}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Preview({ document }: { document: ReceiptDocumentDetail }) {
  const [broken, setBroken] = useState(false);
  const url = document.previewUrl;
  const isPdf = document.source.detectedType === 'pdf' || document.source.declaredContentType === 'application/pdf';

  if (!url) return <p className='text-sm text-muted'>The original file cannot be previewed right now.</p>;
  if (isPdf || broken) {
    return (
      <div className='text-sm'>
        {broken && <p className='mb-2 text-muted'>This image format cannot be shown in your browser.</p>}
        <a href={url} target='_blank' rel='noopener noreferrer' className='inline-flex items-center gap-1.5 font-medium text-primary hover:underline'>
          <FileText className='h-4 w-4' aria-hidden />
          Open the original {isPdf ? 'PDF' : 'file'}
          <ExternalLink className='h-3.5 w-3.5' aria-hidden />
        </a>
        {document.source.pageCount ? <p className='mt-1 text-muted'>{document.source.pageCount} page{document.source.pageCount === 1 ? '' : 's'}</p> : null}
        <p className='mt-1 text-xs text-muted'>The link is short-lived. Reload this page if it has expired.</p>
      </div>
    );
  }
  return (
    <a href={url} target='_blank' rel='noopener noreferrer'>
      {/* eslint-disable-next-line @next/next/no-img-element -- short-lived presigned URL, same as the bill receipt preview */}
      <img src={url} alt='Original document' onError={() => setBroken(true)} className='max-h-[32rem] w-full rounded-lg border border-border object-contain' />
    </a>
  );
}

/* ─── Page ───────────────────────────────────────────────────────────────── */

export default function DocumentReviewPage() {
  const { status: sessionStatus } = useSession({ required: true });
  const router = useRouter();
  const params = useParams();
  const documentId = params.documentId as string;
  const confirm = useConfirm();

  const query = useApiData<ReceiptDocumentDetail>(sessionStatus === 'authenticated' ? `/api/receipts/${documentId}` : null, 'Failed to load this document.');
  const document = query.data;
  const reload = query.reload;
  const [form, setForm] = useState<FormState | null>(null);
  const [busy, setBusy] = useState<'save' | 'confirm' | 'reprocess' | 'delete' | 'business' | null>(null);

  // While the pipeline is still working on this document, poll its status and reload when it moves on.
  const inFlight = useMemo(() => {
    const map: Record<string, EDocumentStatus> = {};
    if (document && isInFlight(document.status, document.createdAt)) map[document._id] = document.status;
    return map;
  }, [document]);
  useDocumentPolling(inFlight, reload);

  /** PATCH and confirm return the document without a preview URL; keep the one already loaded. */
  const applyServerDocument = (next: ReceiptDocumentDetail) =>
    query.mutate((previous) => ({ ...next, previewUrl: next.previewUrl ?? previous?.previewUrl ?? null }));

  const current = document?.current ?? null;
  const validation = document?.validation ?? null;
  const editable = !!document && !!current && !!document.extraction && REVIEWABLE_STATUSES.includes(document.status);
  const editing = form !== null;

  const issueFields = useMemo(() => new Set((validation?.errors ?? []).map((issue) => issue.field).filter(Boolean)), [validation]);

  /** Badges for one editable value: where it came from, plus whether a check on it failed. */
  function badgesFor(path: string, value: unknown): ReactNode {
    if (!document || !current) return null;
    const kinds: Provenance[] = [];
    if (document.correctedFields.includes(path)) kinds.push('corrected');
    else if (value === null || value === undefined) kinds.push(current.missingFields.includes(path) ? 'missing' : 'notFound');
    else kinds.push('ai');
    if (issueFields.has(path)) kinds.push('unresolved');
    return kinds.map((kind) => <ProvenanceBadge key={kind} kind={kind} />);
  }

  async function handleSave() {
    if (!form || !current) return;
    const result = buildPatch(form, buildForm(current));
    if ('error' in result) {
      toast.error(result.error);
      return;
    }
    if (Object.keys(result.patch).length === 0) {
      setForm(null);
      return;
    }
    try {
      setBusy('save');
      applyServerDocument(await apiRequest<ReceiptDocumentDetail>(`/api/receipts/${documentId}`, { method: 'PATCH', body: result.patch }));
      setForm(null);
      toast.success('Changes saved');
    } catch (error) {
      toast.error(errorMessage(error, 'Failed to save changes'));
    } finally {
      setBusy(null);
    }
  }

  async function handleBusinessToggle(checked: boolean) {
    try {
      setBusy('business');
      applyServerDocument(await apiRequest<ReceiptDocumentDetail>(`/api/receipts/${documentId}`, { method: 'PATCH', body: { businessExpenseConfirmed: checked } }));
    } catch (error) {
      toast.error(errorMessage(error, 'Failed to update'));
    } finally {
      setBusy(null);
    }
  }

  async function handleConfirm(keepDuplicate: boolean) {
    try {
      setBusy('confirm');
      applyServerDocument(
        await apiRequest<ReceiptDocumentDetail>(`/api/receipts/${documentId}/confirm`, { method: 'POST', body: keepDuplicate ? { keepDuplicate: true } : {} })
      );
      toast.success('Confirmed and saved as a bill');
    } catch (error) {
      if (error instanceof ApiError && error.code === 'MISSING_REQUIRED_FIELDS' && Array.isArray(error.details)) {
        const names = error.details.map((field) => fieldLabel(String(field)) ?? String(field)).join(', ');
        toast.error(`Add these before saving: ${names}`);
      } else {
        toast.error(errorMessage(error, 'Failed to confirm this document'));
      }
    } finally {
      setBusy(null);
    }
  }

  async function handleReprocess() {
    try {
      setBusy('reprocess');
      const result = await apiRequest<DocumentStatusInfo>(`/api/receipts/${documentId}/reprocess`, { method: 'POST', body: {} });
      if (result?.status === EDocumentStatus.FAILED) toast.error(result.failure?.message ?? 'Processing failed again');
      else toast.success('Processing again');
      reload();
    } catch (error) {
      toast.error(errorMessage(error, 'Failed to reprocess this document'));
    } finally {
      setBusy(null);
    }
  }

  async function handleDelete() {
    if (!document) return;
    let deleteBill = false;
    if (document.billId) {
      // Asked first, and Escape keeps the bill, so the destructive choice is never the default.
      deleteBill = await confirm({
        title: 'Delete the saved bill too?',
        message: 'A bill was saved from this document. You can keep the bill in your records and delete only the document, or delete both.',
        confirmText: 'Delete bill too',
        cancelText: 'Keep the bill',
        danger: true,
      });
    }
    const ok = await confirm({
      title: deleteBill ? 'Delete this document and its bill?' : 'Delete this document?',
      message: `The uploaded file and everything read from it will be permanently removed. ${
        document.billId ? (deleteBill ? 'The saved bill will be deleted as well.' : 'The saved bill will be kept.') : ''
      } This cannot be undone.`,
      confirmText: 'Delete',
      danger: true,
    });
    if (!ok) return;

    try {
      setBusy('delete');
      await apiRequest(`/api/receipts/${documentId}${deleteBill ? '?deleteBill=true' : ''}`, { method: 'DELETE' });
      toast.success('Document deleted');
      router.push('/bills/receipts');
    } catch (error) {
      toast.error(errorMessage(error, 'Failed to delete this document'));
      setBusy(null);
    }
  }

  /* ── Loading / error shells ── */
  if (!document) {
    return (
      <div className='min-h-screen bg-background'>
        <AppHeader />
        <div className='mx-auto max-w-5xl px-4 py-8 pb-24 md:pb-8'>
          {!query.error ? (
            <div className='flex items-center justify-center py-20'>
              <div className='h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent' />
            </div>
          ) : (
            <div className='rounded-xl border border-dashed border-border py-16 text-center'>
              <p className='text-lg text-muted'>{query.error}</p>
              <div className='mt-4 flex justify-center gap-2'>
                <button type='button' onClick={reload} className='btn-ghost'>
                  Try again
                </button>
                <Link href='/bills/receipts' className='btn-primary'>
                  Back to documents
                </Link>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  const badge = describeStatus(document);
  const processing = isInFlight(document.status, document.createdAt);
  const failed = document.status === EDocumentStatus.FAILED;
  const reviewed = !!document.reviewedAt;
  const duplicate = document.duplicate ?? null;
  const duplicateKept = !!duplicate && reviewed && document.status === EDocumentStatus.COMPLETED;
  const duplicateOpen = !!duplicate && !duplicateKept;
  const canConfirm = editable && !duplicateOpen && !(reviewed && document.status === EDocumentStatus.COMPLETED);
  const title = current?.merchant.name || document.source.originalFilename || 'Document';
  const categoryCorrected = document.correctedFields.includes('category');
  const electricity = current?.electricity ?? null;
  const metrics = document.enrichment?.electricity ?? null;

  const setMerchant = (key: MerchantField, value: string) => setForm((f) => (f ? { ...f, merchant: { ...f.merchant, [key]: value } } : f));
  const setInvoice = (key: InvoiceField, value: string) => setForm((f) => (f ? { ...f, invoice: { ...f.invoice, [key]: value } } : f));
  const setTotal = (key: TotalField, value: string) => setForm((f) => (f ? { ...f, totals: { ...f.totals, [key]: value } } : f));
  const setItem = (index: number, changes: Partial<ItemForm>) =>
    setForm((f) => (f ? { ...f, items: f.items.map((item, i) => (i === index ? { ...item, ...changes } : item)) } : f));

  return (
    <div className='min-h-screen bg-background'>
      <AppHeader />
      <div className='mx-auto max-w-5xl px-4 py-8 pb-24 md:pb-8'>
        <Link href='/bills/receipts' className='mb-4 inline-flex items-center gap-1 text-sm text-muted hover:text-foreground'>
          <ArrowLeft className='h-4 w-4' aria-hidden />
          Back to documents
        </Link>

        {/* Header */}
        <div className='flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between'>
          <div className='min-w-0'>
            <div className='flex flex-wrap items-center gap-2'>
              <h1 className='break-words text-2xl font-bold text-foreground'>{title}</h1>
              <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium ${badge.className}`}>
                {processing && <Loader2 className='h-3 w-3 animate-spin' aria-hidden />}
                {badge.label}
              </span>
            </div>
            <p className='mt-1 text-sm text-muted'>
              {[
                current ? DOCUMENT_TYPE_LABELS[current.documentType] ?? null : null,
                document.source.originalFilename,
                `Uploaded ${formatDate(document.createdAt)}`,
                reviewed ? `Reviewed by you on ${formatDate(document.reviewedAt)}` : null,
              ]
                .filter(Boolean)
                .join(' \u00B7 ')}
            </p>
            {document.billId && (
              <Link href={`/bills/${document.billId}`} className='mt-1 inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline'>
                View the saved bill
                <ExternalLink className='h-3.5 w-3.5' aria-hidden />
              </Link>
            )}
          </div>
          <div className='flex shrink-0 flex-wrap gap-2'>
            {editable && !editing && (
              <button type='button' onClick={() => current && setForm(buildForm(current))} disabled={busy !== null} className='rounded-lg border border-border px-3 py-1.5 text-sm text-foreground hover:bg-secondary disabled:opacity-50'>
                Edit
              </button>
            )}
            {failed && document.failure?.retryable && (
              <button type='button' onClick={handleReprocess} disabled={busy !== null} className='inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm text-foreground hover:bg-secondary disabled:opacity-50'>
                <RefreshCw className={`h-3.5 w-3.5 ${busy === 'reprocess' ? 'animate-spin' : ''}`} aria-hidden />
                {busy === 'reprocess' ? 'Reprocessing…' : 'Reprocess'}
              </button>
            )}
            <button type='button' onClick={handleDelete} disabled={busy !== null} className='rounded-lg bg-red-500/10 px-3 py-1.5 text-sm text-red-500 hover:bg-red-500/20 disabled:opacity-50'>
              {busy === 'delete' ? 'Deleting…' : 'Delete'}
            </button>
          </div>
        </div>

        <div className='mt-6 space-y-4'>
          {/* Status banners */}
          {processing && (
            <div className='flex items-center gap-3 rounded-xl border border-border bg-card p-4 text-sm text-foreground' role='status'>
              <Loader2 className='h-4 w-4 shrink-0 animate-spin text-primary' aria-hidden />
              This document is still being processed. This page updates by itself when it is ready.
            </div>
          )}
          {document.status === EDocumentStatus.UPLOADED && !processing && (
            <div className='rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 text-sm text-foreground'>
              The upload for this document never finished, so there is nothing to process. Delete it and upload the file again.
            </div>
          )}
          {failed && (
            <div className='rounded-xl border border-red-500/30 bg-red-500/5 p-4 text-sm text-foreground'>
              <p className='font-semibold'>This document could not be processed</p>
              <p className='mt-1'>{document.failure?.message ?? 'Processing failed.'}</p>
              <p className='mt-1 text-muted'>
                {document.failure?.retryable ? 'You can try processing it again.' : 'Processing it again will not help. Delete it and upload a different file.'}
              </p>
            </div>
          )}

          {/* Duplicate */}
          {duplicate && (
            <div className='rounded-xl border border-orange-500/30 bg-orange-500/5 p-4 text-sm text-foreground'>
              <p className='flex items-center gap-2 font-semibold'>
                <AlertTriangle className='h-4 w-4 text-orange-600' aria-hidden />
                {duplicateKept ? 'Flagged as a possible duplicate (you chose to keep it)' : duplicate.kind === 'confirmed' ? 'This looks like a duplicate' : 'This might be a duplicate'}
              </p>
              <p className='mt-1'>{DUPLICATE_REASON_LABELS[duplicate.reason] ?? 'It matches a document you uploaded earlier.'}</p>
              <div className='mt-2 flex flex-wrap gap-x-4 gap-y-1'>
                {duplicate.ofDocumentId && (
                  <Link href={`/bills/receipts/${duplicate.ofDocumentId}`} className='font-medium text-primary hover:underline'>
                    Open the earlier document
                  </Link>
                )}
                {duplicate.ofBillId && (
                  <Link href={`/bills/${duplicate.ofBillId}`} className='font-medium text-primary hover:underline'>
                    Open the earlier bill
                  </Link>
                )}
              </div>
              {duplicateOpen && (
                <>
                  {!editable && <p className='mt-2 text-muted'>It was not read again, so it cannot be saved as a separate bill.</p>}
                  <div className='mt-3 flex flex-wrap gap-2'>
                    {editable && (
                      <button type='button' onClick={() => handleConfirm(true)} disabled={busy !== null || editing} className='btn-ghost'>
                        {busy === 'confirm' ? 'Saving…' : 'Keep anyway and save as a bill'}
                      </button>
                    )}
                    <button type='button' onClick={handleDelete} disabled={busy !== null} className='btn-danger'>
                      <Trash2 className='h-4 w-4' aria-hidden />
                      Delete this document
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {/* Validation */}
          {validation && (
            <>
              <IssueList title='Checks that did not pass' issues={validation.errors} tone='error' />
              <IssueList title='Warnings' issues={validation.warnings} tone='warning' />
            </>
          )}

          {current && (
            <div className='rounded-xl border border-border bg-card p-4 text-xs text-muted'>
              <p>
                Values on this page were read from your document by AI and have not been checked by a person. Each one is labelled with where it came from:
              </p>
              <div className='mt-2 flex flex-wrap gap-1.5'>
                {(['ai', 'calculated', 'corrected', 'suggested', 'unresolved', 'missing'] as Provenance[]).map((kind) => (
                  <ProvenanceBadge key={kind} kind={kind} />
                ))}
              </div>
            </div>
          )}

          <div className='grid gap-4 lg:grid-cols-5'>
            {/* Original */}
            <div className={current ? 'lg:col-span-2' : 'lg:col-span-5'}>
              <div className='lg:sticky lg:top-20'>
                <Section title='Original document'>
                  <Preview document={document} />
                </Section>
              </div>
            </div>

            {current && (
              <div className='space-y-4 lg:col-span-3'>
                {current.summary && (
                  <p className='flex flex-wrap items-center gap-1.5 text-sm text-muted'>
                    <span>{current.summary}</span>
                    <ProvenanceBadge kind='ai' />
                  </p>
                )}

                {/* Merchant */}
                <Section title='Merchant'>
                  {form ? (
                    <div className='grid gap-4 sm:grid-cols-2'>
                      {MERCHANT_FIELDS.map((field) => (
                        <label key={field.key} className={`block text-sm font-medium text-foreground ${field.wide ? 'sm:col-span-2' : ''}`}>
                          {field.label}
                          <input type='text' value={form.merchant[field.key]} onChange={(e) => setMerchant(field.key, e.target.value)} className={inputClass} />
                        </label>
                      ))}
                    </div>
                  ) : (
                    <dl className='grid gap-4 sm:grid-cols-2'>
                      {MERCHANT_FIELDS.map((field) => (
                        <Value key={field.key} label={field.label} wide={field.wide} badges={badgesFor(`merchant.${field.key}`, current.merchant[field.key])}>
                          {current.merchant[field.key] ?? '—'}
                        </Value>
                      ))}
                      {document.enrichment?.merchantCanonicalName && (
                        <Value label='Matched to known merchant' badges={<ProvenanceBadge kind='calculated' />}>
                          {document.enrichment.merchantCanonicalName}
                        </Value>
                      )}
                      {validation?.abnFormatValid === true && (
                        <Value label='ABN format check' badges={<ProvenanceBadge kind='calculated' />}>
                          Passes the ABN checksum. This checks the number&apos;s format only, not who it belongs to.
                        </Value>
                      )}
                      <ReadOnlyExtras merchant={current.merchant} buyer={current.buyer} />
                    </dl>
                  )}
                </Section>

                {/* Document details */}
                <Section title='Document details'>
                  {form ? (
                    <div className='grid gap-4 sm:grid-cols-2'>
                      {INVOICE_FIELDS.map((field) => (
                        <label key={field.key} className='block text-sm font-medium text-foreground'>
                          {field.label}
                          <input type={field.date ? 'date' : 'text'} value={form.invoice[field.key]} onChange={(e) => setInvoice(field.key, e.target.value)} className={inputClass} />
                        </label>
                      ))}
                      <label className='block text-sm font-medium text-foreground'>
                        Payment method
                        <input type='text' value={form.paymentMethod} onChange={(e) => setForm({ ...form, paymentMethod: e.target.value })} className={inputClass} />
                      </label>
                    </div>
                  ) : (
                    <dl className='grid gap-4 sm:grid-cols-2'>
                      {INVOICE_FIELDS.map((field) => (
                        <Value key={field.key} label={field.label} badges={badgesFor(`invoice.${field.key}`, current.invoice[field.key])}>
                          {field.date ? formatDate(current.invoice[field.key]) : current.invoice[field.key] ?? '—'}
                        </Value>
                      ))}
                      <Value label='Payment method' badges={badgesFor('payment.paymentMethod', current.payment.paymentMethod)}>
                        {current.payment.paymentMethod ?? '—'}
                      </Value>
                      <ReadOnlyDetails current={current} />
                    </dl>
                  )}
                </Section>

                {/* Totals */}
                <Section title='Totals'>
                  {form ? (
                    <div className='grid gap-4 sm:grid-cols-3'>
                      {TOTAL_FIELDS.map((field) => (
                        <label key={field.key} className='block text-sm font-medium text-foreground'>
                          {field.label} ($)
                          <input type='text' inputMode='decimal' value={form.totals[field.key]} onChange={(e) => setTotal(field.key, e.target.value)} placeholder='—' className={inputClass} />
                        </label>
                      ))}
                    </div>
                  ) : (
                    <dl className='grid gap-4 sm:grid-cols-3'>
                      {TOTAL_FIELDS.map((field) => (
                        <Value key={field.key} label={field.label} badges={badgesFor(`totals.${field.key}`, current.totals[field.key])}>
                          {formatCents(current.totals[field.key])}
                        </Value>
                      ))}
                    </dl>
                  )}
                </Section>

                {/* GST */}
                {validation && (
                  <Section title='GST breakdown'>
                    <dl className='grid gap-4 sm:grid-cols-2'>
                      <Value label='GST printed on the document' badges={badgesFor('totals.gstCents', validation.printedGstCents)}>
                        {formatCents(validation.printedGstCents)}
                      </Value>
                      <Value label='Expected GST' badges={validation.expectedGstCents !== null ? <ProvenanceBadge kind='calculated' /> : undefined}>
                        {validation.expectedGstCents !== null ? formatCents(validation.expectedGstCents) : 'Not calculated'}
                      </Value>
                    </dl>
                    <p className='mt-3 text-sm text-muted'>{GST_BASIS_TEXT[validation.gstBasis]}</p>
                    <p className={`mt-1 text-sm ${validation.gstReconciled === false ? 'text-red-500' : 'text-muted'}`}>
                      {validation.gstReconciled === true
                        ? 'The printed GST and the expected GST agree.'
                        : validation.gstReconciled === false
                          ? 'The printed GST and the expected GST do not agree. Check the GST amount and the line items.'
                          : 'The printed GST could not be compared with an expected figure.'}
                    </p>
                    <p className='mt-1 flex flex-wrap items-center gap-1.5 text-sm text-muted'>
                      Line prices include GST: {current.pricesIncludeGst === true ? 'yes' : current.pricesIncludeGst === false ? 'no' : 'not stated on the document'}
                      {current.pricesIncludeGst !== null && <ProvenanceBadge kind='ai' />}
                    </p>
                    <div className='mt-4 border-t border-border pt-3'>
                      <p className='mb-2 flex items-center gap-1.5 text-xs font-medium text-muted'>
                        Arithmetic checks <ProvenanceBadge kind='calculated' />
                      </p>
                      <ul className='space-y-1'>
                        <CheckRow label='Line items against the total' result={validation.itemsReconciled} />
                        <CheckRow label='Subtotal and GST against the total' result={validation.totalsReconciled} />
                        <CheckRow label='Amount due against total and payments' result={validation.balanceReconciled} />
                      </ul>
                    </div>
                  </Section>
                )}

                {/* Line items */}
                <Section
                  title={`Line items (${(form ?? current).items.length})`}
                  badge={!form && current.items.length > 0 ? <ProvenanceBadge kind={document.correctedFields.includes('items') ? 'corrected' : 'ai'} /> : undefined}
                  action={
                    form ? (
                      <button type='button' onClick={() => setForm({ ...form, items: [...form.items, { ...BLANK_ITEM }] })} className='inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline'>
                        <Plus className='h-4 w-4' aria-hidden />
                        Add line
                      </button>
                    ) : undefined
                  }
                >
                  {form ? (
                    form.items.length === 0 ? (
                      <p className='text-sm text-muted'>No line items. Use “Add line” to add one.</p>
                    ) : (
                      <div className='space-y-4'>
                        {form.items.map((item, index) => (
                          <div key={index} className='rounded-lg border border-border p-3'>
                            <div className='flex items-start gap-2'>
                              <label className='block flex-1 text-xs font-medium text-muted'>
                                Line {index + 1} description
                                <input type='text' value={item.description} onChange={(e) => setItem(index, { description: e.target.value })} className={inputClass} />
                              </label>
                              <button
                                type='button'
                                onClick={() => setForm({ ...form, items: form.items.filter((_, i) => i !== index) })}
                                aria-label={`Remove line ${index + 1}`}
                                className='mt-5 rounded-lg p-2 text-muted hover:bg-red-500/10 hover:text-red-500'
                              >
                                <Trash2 className='h-4 w-4' aria-hidden />
                              </button>
                            </div>
                            <div className='mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4'>
                              <label className='block text-xs font-medium text-muted'>
                                Quantity
                                <input type='text' inputMode='decimal' value={item.quantity} onChange={(e) => setItem(index, { quantity: e.target.value })} className={inputClass} />
                              </label>
                              <label className='block text-xs font-medium text-muted'>
                                Unit
                                <input type='text' value={item.unit} onChange={(e) => setItem(index, { unit: e.target.value })} placeholder='each, kg, L' className={inputClass} />
                              </label>
                              <label className='block text-xs font-medium text-muted'>
                                Unit price ($)
                                <input type='text' inputMode='decimal' value={item.unitPrice} onChange={(e) => setItem(index, { unitPrice: e.target.value })} className={inputClass} />
                              </label>
                              <label className='block text-xs font-medium text-muted'>
                                Discount ($)
                                <input type='text' inputMode='decimal' value={item.discount} onChange={(e) => setItem(index, { discount: e.target.value })} className={inputClass} />
                              </label>
                              <label className='block text-xs font-medium text-muted'>
                                Line total ($)
                                <input type='text' inputMode='decimal' value={item.total} onChange={(e) => setItem(index, { total: e.target.value })} className={inputClass} />
                              </label>
                              <label className='block text-xs font-medium text-muted'>
                                GST ($)
                                <input type='text' inputMode='decimal' value={item.gst} onChange={(e) => setItem(index, { gst: e.target.value })} className={inputClass} />
                              </label>
                              <label className='block text-xs font-medium text-muted'>
                                GST treatment
                                <select value={item.gstTreatment} onChange={(e) => setItem(index, { gstTreatment: e.target.value as GstTreatment })} className={inputClass}>
                                  {(Object.keys(GST_TREATMENT_LABELS) as GstTreatment[]).map((treatment) => (
                                    <option key={treatment} value={treatment}>{GST_TREATMENT_LABELS[treatment]}</option>
                                  ))}
                                </select>
                              </label>
                              <label className='block text-xs font-medium text-muted'>
                                Category
                                <select value={item.category} onChange={(e) => setItem(index, { category: e.target.value })} className={inputClass}>
                                  <option value=''>Same as document</option>
                                  {Object.values(EExpenseCategory).map((category) => (
                                    <option key={category} value={category}>{EXPENSE_CATEGORY_LABELS[category]}</option>
                                  ))}
                                </select>
                              </label>
                              <label className='col-span-2 block text-xs font-medium text-muted'>
                                Product code
                                <input type='text' value={item.productCode} onChange={(e) => setItem(index, { productCode: e.target.value })} className={inputClass} />
                              </label>
                            </div>
                          </div>
                        ))}
                      </div>
                    )
                  ) : current.items.length === 0 ? (
                    <p className='text-sm text-muted'>No line items were read from this document.</p>
                  ) : (
                    <div className='divide-y divide-border'>
                      {current.items.map((item, index) => {
                        const lineWarning = validation?.warnings.find((issue) => issue.field === `items.${index}`);
                        return (
                          <div key={index} className='py-2.5 first:pt-0 last:pb-0'>
                            <div className='flex items-start justify-between gap-3'>
                              <div className='min-w-0'>
                                <p className='break-words text-sm text-foreground'>{item.description ?? <span className='text-muted'>No description read</span>}</p>
                                <p className='mt-0.5 text-xs text-muted'>
                                  {[
                                    item.quantity !== null ? `${item.quantity}${item.unit ? ` ${item.unit}` : ''}${item.unitPriceCents !== null ? ` × ${formatCents(item.unitPriceCents)}` : ''}` : null,
                                    item.discountCents !== null ? `Discount ${formatCents(item.discountCents)}` : null,
                                    `GST: ${GST_TREATMENT_LABELS[item.gstTreatment] ?? item.gstTreatment}${item.gstCents !== null ? ` (${formatCents(item.gstCents)})` : ''}`,
                                    item.category ? expenseCategoryLabel(item.category) : null,
                                    item.productCode ? `Code ${item.productCode}` : null,
                                  ]
                                    .filter(Boolean)
                                    .join(' \u00B7 ')}
                                </p>
                              </div>
                              <div className='flex shrink-0 items-center gap-1.5'>
                                <span className='text-sm font-medium text-foreground'>{formatCents(item.totalCents)}</span>
                                {item.totalCents === null && <ProvenanceBadge kind='notFound' label='Amount not read' />}
                              </div>
                            </div>
                            {lineWarning && (
                              <p className='mt-1 flex flex-wrap items-center gap-1.5 text-xs text-amber-600'>
                                <ProvenanceBadge kind='unresolved' />
                                {lineWarning.message}
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </Section>

                {/* Category */}
                <Section title='Expense category'>
                  {form ? (
                    <label className='block text-sm font-medium text-foreground'>
                      Category
                      <select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} className={inputClass}>
                        {!form.category && <option value=''>Choose a category</option>}
                        {Object.values(EExpenseCategory).map((category) => (
                          <option key={category} value={category}>{EXPENSE_CATEGORY_LABELS[category]}</option>
                        ))}
                      </select>
                      <span className='mt-1 block text-xs font-normal text-muted'>Your choice is remembered for this merchant&apos;s future documents.</span>
                    </label>
                  ) : (
                    <>
                      <div className='flex flex-wrap items-center gap-1.5'>
                        <span className='text-sm font-medium text-foreground'>{expenseCategoryLabel(current.category)}</span>
                        {categoryCorrected ? <ProvenanceBadge kind='corrected' label='You chose' /> : reviewed ? <ProvenanceBadge kind='confirmed' /> : <ProvenanceBadge kind='suggested' />}
                      </div>
                      {!categoryCorrected && !reviewed && (
                        <p className='mt-1 text-sm text-muted'>
                          {CATEGORY_SOURCE_TEXT[document.enrichment?.categorySource ?? ''] ?? 'This is a suggestion.'} It stays a suggestion until you confirm the document or choose a category yourself.
                        </p>
                      )}
                    </>
                  )}

                  <div className='mt-4 border-t border-border pt-3'>
                    <label className='flex items-start gap-2.5 text-sm text-foreground'>
                      <input
                        type='checkbox'
                        checked={document.businessExpenseConfirmed}
                        disabled={!editable || editing || busy !== null}
                        onChange={(e) => handleBusinessToggle(e.target.checked)}
                        className='mt-0.5 h-4 w-4 rounded border-border'
                      />
                      <span>
                        I confirm this is a business expense
                        <span className='mt-0.5 block text-xs text-muted'>
                          Only expenses you tick here are counted in the business figures of your GST summary. Nothing is treated as a business expense automatically.
                        </span>
                      </span>
                    </label>
                    {current.category === EExpenseCategory.BUSINESS && !document.businessExpenseConfirmed && (
                      <p className='mt-2 flex flex-wrap items-center gap-1.5 text-xs text-amber-600'>
                        <ProvenanceBadge kind='suggested' />
                        “{EXPENSE_CATEGORY_LABELS[EExpenseCategory.BUSINESS]}” is only a suggested category. It is not counted as a business expense unless you tick the box above.
                      </p>
                    )}
                  </div>
                </Section>

                {/* Tax invoice indicators */}
                {validation?.taxInvoice && (
                  <Section title='Tax invoice indicators' badge={<ProvenanceBadge kind='calculated' />}>
                    <p className='text-sm text-muted'>
                      {TAX_INVOICE_BANDS[validation.taxInvoice.band] ?? ''}
                      {validation.taxInvoice.indicatorsComplete === true && '. All of the listed details were found on the document.'}
                      {validation.taxInvoice.indicatorsComplete === false && '. Some of the listed details were not found on the document.'}
                      {validation.taxInvoice.indicatorsComplete === null && '.'}
                    </p>
                    <ul className='mt-3 space-y-1 text-sm'>
                      {validation.taxInvoice.present.map((label) => (
                        <li key={label} className='flex items-start gap-2 text-foreground'>
                          <Check className='mt-0.5 h-4 w-4 shrink-0 text-muted' aria-hidden />
                          <span>{label} <span className='text-muted'>(found)</span></span>
                        </li>
                      ))}
                      {validation.taxInvoice.missing.map((label) => (
                        <li key={label} className='flex items-start gap-2 text-foreground'>
                          <Minus className='mt-0.5 h-4 w-4 shrink-0 text-amber-600' aria-hidden />
                          <span>{label} <span className='text-amber-600'>(not found)</span></span>
                        </li>
                      ))}
                    </ul>
                    <p className='mt-3 text-xs text-muted'>{validation.taxInvoice.disclaimer}</p>
                  </Section>
                )}

                {/* Electricity */}
                {electricity && (
                  <Section title='Electricity bill'>
                    <p className='mb-2 flex items-center gap-1.5 text-xs font-medium text-muted'>
                      Read from the bill <ProvenanceBadge kind='ai' />
                    </p>
                    <dl className='grid gap-4 sm:grid-cols-3'>
                      {(
                        [
                          ['NMI', electricity.nmi],
                          ['Billing period', current.invoice.billingPeriodStart || current.invoice.billingPeriodEnd ? `${formatDate(current.invoice.billingPeriodStart)} – ${formatDate(current.invoice.billingPeriodEnd)}` : null],
                          ['Billing days', electricity.billingDays],
                          ['Total usage', electricity.totalKwh !== null ? `${electricity.totalKwh} kWh` : null],
                          ['Peak usage', electricity.peakKwh !== null ? `${electricity.peakKwh} kWh` : null],
                          ['Off-peak usage', electricity.offPeakKwh !== null ? `${electricity.offPeakKwh} kWh` : null],
                          ['Shoulder usage', electricity.shoulderKwh !== null ? `${electricity.shoulderKwh} kWh` : null],
                          ['Daily supply charge', electricity.dailySupplyChargeCentsPerDay !== null ? `${electricity.dailySupplyChargeCentsPerDay} c/day` : null],
                          ['Solar export', electricity.solarExportKwh !== null ? `${electricity.solarExportKwh} kWh` : null],
                          ['Feed-in tariff', electricity.feedInTariffCentsPerKwh !== null ? `${electricity.feedInTariffCentsPerKwh} c/kWh` : null],
                          ['Solar credit', electricity.solarCreditCents !== null ? formatCents(electricity.solarCreditCents) : null],
                          ['Demand', electricity.demandKw !== null ? `${electricity.demandKw} kW` : null],
                          ['Demand charge', electricity.demandChargeCents !== null ? formatCents(electricity.demandChargeCents) : null],
                          ['Rebates', electricity.rebatesCents !== null ? formatCents(electricity.rebatesCents) : null],
                          ['Battery / VPP credit', electricity.batteryOrVppCreditCents !== null ? formatCents(electricity.batteryOrVppCreditCents) : null],
                        ] as [string, string | number | null][]
                      )
                        .filter(([, value]) => value !== null)
                        .map(([label, value]) => (
                          <Value key={label} label={label}>{value}</Value>
                        ))}
                    </dl>

                    {electricity.usageRates.length > 0 && (
                      <div className='mt-4 overflow-x-auto'>
                        <table className='w-full text-left text-sm'>
                          <thead className='text-xs text-muted'>
                            <tr>
                              <th className='py-1 pr-3 font-medium'>Usage charge</th>
                              <th className='py-1 pr-3 text-right font-medium'>kWh</th>
                              <th className='py-1 pr-3 text-right font-medium'>Rate (c/kWh)</th>
                              <th className='py-1 text-right font-medium'>Amount</th>
                            </tr>
                          </thead>
                          <tbody className='divide-y divide-border text-foreground'>
                            {electricity.usageRates.map((rate, index) => (
                              <tr key={index}>
                                <td className='py-1.5 pr-3'>{rate.label ?? 'Usage'}</td>
                                <td className='py-1.5 pr-3 text-right'>{rate.kwh ?? '—'}</td>
                                <td className='py-1.5 pr-3 text-right'>{rate.rateCentsPerKwh ?? '—'}</td>
                                <td className='py-1.5 text-right'>{formatCents(rate.amountCents)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}

                    {metrics && (
                      <div className='mt-4 border-t border-border pt-3'>
                        <p className='mb-2 flex items-center gap-1.5 text-xs font-medium text-muted'>
                          Worked out from the bill, not printed on it <ProvenanceBadge kind='calculated' />
                        </p>
                        <dl className='grid gap-4 sm:grid-cols-3'>
                          <Value label='Billing days'>{metrics.billingDays ?? '—'}</Value>
                          <Value label='Total usage'>{metrics.totalKwh !== null ? `${metrics.totalKwh} kWh` : '—'}</Value>
                          <Value label='Average daily usage'>{metrics.averageDailyKwh !== null ? `${metrics.averageDailyKwh} kWh` : '—'}</Value>
                          <Value label='Average daily cost'>{formatCents(metrics.averageDailyCostCents)}</Value>
                          <Value label='Effective cost per kWh'>{metrics.effectiveCentsPerKwh !== null ? `${metrics.effectiveCentsPerKwh} c` : '—'}</Value>
                        </dl>
                        <p className='mt-2 text-xs text-muted'>Effective cost per kWh is the whole bill divided by usage. It includes supply charges, so it is not your tariff rate.</p>
                      </div>
                    )}
                    {editable && <p className='mt-3 text-xs text-muted'>Electricity details cannot be edited here.</p>}
                  </Section>
                )}

                {/* Evidence */}
                {current.fieldEvidence.length > 0 && (
                  <details className='rounded-xl border border-border bg-card p-4'>
                    <summary className='cursor-pointer text-sm font-semibold text-foreground'>Text the AI quoted from the document</summary>
                    <ul className='mt-3 space-y-2 text-sm'>
                      {current.fieldEvidence.map((evidence, index) => (
                        <li key={index}>
                          <span className='font-medium text-foreground'>{evidence.field}</span>
                          <span className='text-muted'>
                            {evidence.page ? ` (page ${evidence.page})` : ''} · {evidence.basis === 'inferred' ? 'inferred by AI, not printed word for word' : 'as printed'}
                          </span>
                          <p className='mt-0.5 break-words font-mono text-xs text-muted'>{evidence.text}</p>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}

                {/* Actions */}
                {editable && (
                  <div className='flex flex-wrap items-center gap-3'>
                    {form ? (
                      <>
                        <button type='button' onClick={handleSave} disabled={busy !== null} className='btn-primary'>
                          {busy === 'save' ? 'Saving…' : 'Save changes'}
                        </button>
                        <button type='button' onClick={() => setForm(null)} disabled={busy !== null} className='btn-ghost'>
                          Cancel
                        </button>
                        {document.billId && <p className='text-xs text-muted'>Saving also updates the saved bill.</p>}
                      </>
                    ) : canConfirm ? (
                      <>
                        <button type='button' onClick={() => handleConfirm(!!duplicate)} disabled={busy !== null} className='btn-primary'>
                          {busy === 'confirm' ? 'Saving…' : document.billId ? 'Confirm details' : 'Confirm and save as a bill'}
                        </button>
                        <p className='text-xs text-muted'>
                          Confirming records that you have checked this document{document.billId ? '' : ' and saves it to your bills'}. Any issues above stay on the record.
                        </p>
                      </>
                    ) : reviewed ? (
                      <p className='text-sm text-muted'>You confirmed this document on {formatDate(document.reviewedAt)}. You can still edit it.</p>
                    ) : null}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Values the AI read that the API does not accept corrections for. Shown only when present. */
function ReadOnlyExtras({ merchant, buyer }: { merchant: ExtractionMerchant; buyer: Extraction['buyer'] }) {
  const rows: [string, string | null][] = [
    ['Legal name', merchant.legalName],
    ['ACN', merchant.acn],
    ['Store number', merchant.storeNumber],
    ['Buyer', buyer.name],
    ['Buyer ABN', buyer.abn],
  ];
  return (
    <>
      {rows
        .filter(([, value]) => value)
        .map(([label, value]) => (
          <Value key={label} label={label} badges={<ProvenanceBadge kind='ai' />}>
            {value}
          </Value>
        ))}
    </>
  );
}

const PAYMENT_STATUS_LABELS: Record<string, string> = { paid: 'Paid', unpaid: 'Unpaid', partially_paid: 'Partially paid', refunded: 'Refunded' };

function ReadOnlyDetails({ current }: { current: Extraction }) {
  const invoice: ExtractionInvoice = current.invoice;
  const rows: [string, string | null][] = [
    ['Purchase time', invoice.purchaseTime],
    ['Billing period', invoice.billingPeriodStart || invoice.billingPeriodEnd ? `${formatDate(invoice.billingPeriodStart)} – ${formatDate(invoice.billingPeriodEnd)}` : null],
    ['Payment status', PAYMENT_STATUS_LABELS[current.payment.paymentStatus] ?? null],
    ['Card ending', current.payment.cardLastFour],
    ['BPAY biller code', current.payment.bpayBillerCode],
    ['BPAY reference', current.payment.bpayReference],
    ['Currency', current.currency],
    ['Labelled “tax invoice”', current.statesTaxInvoice === null ? null : current.statesTaxInvoice ? 'Yes' : 'No'],
  ];
  return (
    <>
      {rows
        .filter(([, value]) => value)
        .map(([label, value]) => (
          <Value key={label} label={label} badges={<ProvenanceBadge kind='ai' />}>
            {value}
          </Value>
        ))}
    </>
  );
}
