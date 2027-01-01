'use client';

import { useSession } from 'next-auth/react';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { AlertTriangle, Camera, ChevronRight, FileText, Loader2, Search, Upload, X } from 'lucide-react';
import { AppHeader } from '@/components/AppHeader';
import {
  ApiError,
  DOCUMENT_TYPE_LABELS,
  UPLOAD_ACCEPT_ATTR,
  describeStatus,
  errorMessage,
  expenseCategoryLabel,
  formatCents,
  formatDate,
  formatFileSize,
  isInFlight,
  resolveContentType,
  uploadDocument,
  type DocumentListItem,
  type ProcessingUsage,
} from '@/lib/receipts';
import { useApiData } from '@/lib/useApiData';
import { useDocumentPolling } from '@/lib/useDocumentPolling';
import { EDocumentStatus } from '@backend/shared/types';

const PAGE_SIZE = 20;

const STATUS_FILTERS: { value: string; label: string }[] = [
  { value: '', label: 'All statuses' },
  { value: 'UPLOADED,QUEUED,PREPROCESSING,EXTRACTING,VALIDATING', label: 'Processing' },
  { value: 'NEEDS_REVIEW', label: 'Needs review' },
  { value: 'DUPLICATE', label: 'Duplicates' },
  { value: 'COMPLETED', label: 'Processed' },
  { value: 'FAILED', label: 'Failed' },
];

const SORTS: { value: string; label: string }[] = [
  { value: 'createdAt:desc', label: 'Newest uploads' },
  { value: 'createdAt:asc', label: 'Oldest uploads' },
  { value: 'date:desc', label: 'Document date (newest)' },
  { value: 'date:asc', label: 'Document date (oldest)' },
  { value: 'total:desc', label: 'Total (highest)' },
  { value: 'total:asc', label: 'Total (lowest)' },
  { value: 'merchant:asc', label: 'Merchant (A–Z)' },
  { value: 'merchant:desc', label: 'Merchant (Z–A)' },
];

type UploadStage = 'preparing' | 'uploading' | 'confirming' | 'done' | 'error';

interface UploadEntry {
  key: string;
  name: string;
  stage: UploadStage;
  message?: string;
  documentId?: string;
}

const STAGE_LABELS: Record<UploadStage, string> = {
  preparing: 'Preparing…',
  uploading: 'Uploading…',
  confirming: 'Starting processing…',
  done: 'Uploaded',
  error: 'Not uploaded',
};

/** Errors that will hit every remaining file too, so there is no point continuing the batch. */
const BATCH_STOPPERS = ['MONTHLY_LIMIT_EXCEEDED', 'RECEIPT_AI_DISABLED'];

const selectClass = 'rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground';

export default function DocumentsPage() {
  const { status } = useSession({ required: true });

  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [sort, setSort] = useState('createdAt:desc');

  const [uploads, setUploads] = useState<UploadEntry[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);

  // Debounce search input
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(searchQuery.trim());
      setPage(1);
    }, 400);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const listPath = useMemo(() => {
    const [sortField, order] = sort.split(':');
    const params = new URLSearchParams({ page: page.toString(), limit: PAGE_SIZE.toString(), sort: sortField, order });
    if (statusFilter) params.set('status', statusFilter);
    if (debouncedQuery) params.set('q', debouncedQuery);
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    return `/api/receipts?${params}`;
  }, [page, statusFilter, debouncedQuery, from, to, sort]);

  const ready = status === 'authenticated';
  const list = useApiData<{ documents: DocumentListItem[]; total: number }>(ready ? listPath : null, 'Failed to load documents');
  const usageQuery = useApiData<ProcessingUsage>(ready ? '/api/usage/receipt-processing' : null);
  const documents = useMemo(() => list.data?.documents ?? [], [list.data]);
  const total = list.data?.total ?? 0;
  const usage = usageQuery.data;
  const reloadDocuments = list.reload;
  const reloadUsage = usageQuery.reload;

  // Poll while anything on this page is still being processed; stops by itself when nothing is.
  const inFlight = useMemo(() => {
    const map: Record<string, EDocumentStatus> = {};
    for (const document of documents) {
      if (isInFlight(document.status, document.createdAt)) map[document._id] = document.status;
    }
    return map;
  }, [documents]);

  useDocumentPolling(inFlight, () => {
    reloadDocuments();
    reloadUsage();
  });

  const patchUpload = (key: string, changes: Partial<UploadEntry>) =>
    setUploads((current) => current.map((entry) => (entry.key === key ? { ...entry, ...changes } : entry)));

  async function handleFiles(fileList: FileList | File[] | null) {
    const files = Array.from(fileList ?? []);
    if (files.length === 0 || uploading) return;

    const batch = Date.now();
    const entries: UploadEntry[] = files.map((file, index) => ({ key: `${batch}-${index}`, name: file.name, stage: 'preparing' }));
    setUploads((current) => [...entries, ...current].slice(0, 30));
    setUploading(true);

    let uploaded = 0;
    let stopMessage: string | null = null;
    for (const [index, file] of files.entries()) {
      const { key } = entries[index];
      if (stopMessage) {
        patchUpload(key, { stage: 'error', message: stopMessage });
        continue;
      }
      const contentType = resolveContentType(file);
      if (!contentType) {
        patchUpload(key, { stage: 'error', message: 'Unsupported file. Use a JPEG, PNG, WebP or HEIC image, or a PDF.' });
        continue;
      }
      if (file.size === 0) {
        patchUpload(key, { stage: 'error', message: 'This file is empty.' });
        continue;
      }
      if (usage && file.size > usage.maxFileSizeBytes) {
        patchUpload(key, { stage: 'error', message: `Too large (${formatFileSize(file.size)}). Files must be ${formatFileSize(usage.maxFileSizeBytes)} or smaller.` });
        continue;
      }

      try {
        const result = await uploadDocument(file, contentType, (stage) => patchUpload(key, { stage }));
        uploaded += 1;
        patchUpload(key, {
          stage: 'done',
          documentId: result.documentId,
          message:
            result.status === EDocumentStatus.FAILED
              ? `Uploaded, but it could not be processed: ${result.failure?.message ?? 'unknown error'}`
              : isInFlight(result.status, new Date().toISOString())
                ? 'Uploaded. Processing has started.'
                : `Uploaded. ${describeStatus(result).label}.`,
        });
        reloadDocuments();
      } catch (error) {
        const message = errorMessage(error, 'Upload failed. Please try again.');
        patchUpload(key, { stage: 'error', message });
        if (error instanceof ApiError && error.code && BATCH_STOPPERS.includes(error.code)) stopMessage = message;
      }
    }

    setUploading(false);
    if (stopMessage) toast.error(stopMessage);
    else if (uploaded > 0) toast.success(uploaded === 1 ? 'Document uploaded' : `${uploaded} documents uploaded`);
    reloadUsage();
    // New uploads sort first, so show the first page (the list itself was refreshed after each file).
    if (uploaded > 0 && page !== 1) setPage(1);
  }

  function onInputChange(event: React.ChangeEvent<HTMLInputElement>) {
    handleFiles(event.target.files);
    event.target.value = '';
  }

  const totalPages = Math.ceil(total / PAGE_SIZE);
  const hasFilters = !!(statusFilter || debouncedQuery || from || to);
  const disabled = usage?.enabled === false;
  const limitReached = !!usage && usage.enabled && usage.remaining <= 0;
  const uploadBlocked = disabled || limitReached || uploading;
  const usedPct = usage && usage.limit > 0 ? Math.min(100, Math.round((usage.used / usage.limit) * 100)) : 0;

  return (
    <div className='min-h-screen bg-background'>
      <AppHeader />
      <div className='mx-auto max-w-4xl px-4 py-8 pb-24 md:pb-8'>
        {/* Header */}
        <div className='mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between'>
          <div>
            <h1 className='text-2xl font-bold text-foreground'>Documents</h1>
            <p className='text-sm text-muted'>
              Upload receipts, invoices and utility bills. We read them, check the GST arithmetic and save them as bills for you to review.
            </p>
          </div>
          <div className='flex shrink-0 gap-2'>
            <Link href='/bills/insights' className='btn-ghost'>
              Insights
            </Link>
            <Link href='/bills' className='btn-ghost'>
              My Bills
            </Link>
          </div>
        </div>

        {/* Usage */}
        {usage ? (
          <div className='mb-4 rounded-xl border border-border bg-card p-4'>
            <div className='flex items-center justify-between gap-3 text-sm'>
              <p className='font-medium text-foreground'>This month&apos;s usage</p>
              <p className='text-muted'>
                {usage.used} of {usage.limit} documents · {usage.remaining} left
              </p>
            </div>
            <div
              className='mt-2 h-2 overflow-hidden rounded-full bg-secondary'
              role='progressbar'
              aria-label='Documents processed this month'
              aria-valuemin={0}
              aria-valuemax={usage.limit}
              aria-valuenow={Math.min(usage.used, usage.limit)}
            >
              <div className={`h-full rounded-full ${limitReached ? 'bg-red-500' : usedPct >= 80 ? 'bg-amber-500' : 'bg-primary'}`} style={{ width: `${usedPct}%` }} />
            </div>
            {limitReached && (
              <p className='mt-2 text-sm text-red-500'>
                You have reached this month&apos;s limit of {usage.limit} documents. Uploads open again next month.
              </p>
            )}
          </div>
        ) : usageQuery.error ? (
          <p className='mb-4 text-sm text-muted'>Usage information is unavailable right now.</p>
        ) : null}

        {disabled && (
          <div className='mb-4 flex items-start gap-3 rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 text-sm text-foreground'>
            <AlertTriangle className='mt-0.5 h-4 w-4 shrink-0 text-amber-600' aria-hidden />
            <p>Document processing is currently unavailable. Your existing documents are still here; new uploads will be accepted once it is switched back on.</p>
          </div>
        )}

        {/* Upload */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            if (!uploadBlocked) setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            if (!uploadBlocked) handleFiles(e.dataTransfer.files);
          }}
          className={`mb-4 rounded-xl border-2 border-dashed p-6 text-center transition-colors ${dragging ? 'border-primary bg-primary/5' : 'border-border bg-card'}`}
        >
          <Upload className='mx-auto h-8 w-8 text-muted' aria-hidden />
          <p className='mt-2 font-medium text-foreground'>Add receipts, invoices or bills</p>
          <p className='mt-1 text-sm text-muted'>
            JPEG, PNG, WebP or HEIC photos, or PDF
            {usage ? ` · up to ${formatFileSize(usage.maxFileSizeBytes)} each · PDFs up to ${usage.maxPages} pages` : ''}
          </p>
          <div className='mt-4 flex flex-wrap justify-center gap-2'>
            <button type='button' className='btn-primary' disabled={uploadBlocked} onClick={() => fileInputRef.current?.click()}>
              {uploading ? <Loader2 className='h-4 w-4 animate-spin' aria-hidden /> : <Upload className='h-4 w-4' aria-hidden />}
              {uploading ? 'Uploading…' : 'Choose files'}
            </button>
            <button type='button' className='btn-ghost md:hidden' disabled={uploadBlocked} onClick={() => cameraInputRef.current?.click()}>
              <Camera className='h-4 w-4' aria-hidden />
              Take photo
            </button>
          </div>
          <input ref={fileInputRef} type='file' multiple accept={UPLOAD_ACCEPT_ATTR} onChange={onInputChange} className='hidden' aria-label='Choose documents to upload' />
          <input ref={cameraInputRef} type='file' accept='image/*' capture='environment' onChange={onInputChange} className='hidden' aria-label='Take a photo of a document' />
        </div>

        {/* Upload progress */}
        {uploads.length > 0 && (
          <div className='mb-6 rounded-xl border border-border bg-card'>
            <div className='flex items-center justify-between border-b border-border px-4 py-2.5'>
              <h2 className='text-sm font-semibold text-foreground'>Uploads</h2>
              {!uploading && (
                <button type='button' onClick={() => setUploads([])} className='text-xs text-muted hover:text-foreground'>
                  Clear
                </button>
              )}
            </div>
            <ul className='divide-y divide-border' aria-live='polite'>
              {uploads.map((entry) => (
                <li key={entry.key} className='flex items-start gap-3 px-4 py-2.5 text-sm'>
                  {entry.stage === 'error' ? (
                    <X className='mt-0.5 h-4 w-4 shrink-0 text-red-500' aria-hidden />
                  ) : entry.stage === 'done' ? (
                    <FileText className='mt-0.5 h-4 w-4 shrink-0 text-muted' aria-hidden />
                  ) : (
                    <Loader2 className='mt-0.5 h-4 w-4 shrink-0 animate-spin text-primary' aria-hidden />
                  )}
                  <div className='min-w-0 flex-1'>
                    <p className='truncate font-medium text-foreground'>{entry.name}</p>
                    <p className={entry.stage === 'error' ? 'text-red-500' : 'text-muted'}>{entry.message ?? STAGE_LABELS[entry.stage]}</p>
                  </div>
                  {entry.documentId && (
                    <Link href={`/bills/receipts/${entry.documentId}`} className='shrink-0 text-sm font-medium text-primary hover:underline'>
                      Open
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Search */}
        <div className='mb-4'>
          <div className='relative'>
            <Search className='absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted' aria-hidden />
            <input
              type='text'
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder='Search by merchant name...'
              aria-label='Search documents by merchant name'
              className='w-full rounded-lg border border-border bg-card py-2.5 pl-10 pr-10 text-sm text-foreground placeholder:text-muted focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary'
            />
            {searchQuery && (
              <button onClick={() => setSearchQuery('')} aria-label='Clear search' className='absolute right-3 top-1/2 -translate-y-1/2 text-muted hover:text-foreground'>
                <X className='h-4 w-4' aria-hidden />
              </button>
            )}
          </div>
        </div>

        {/* Filters */}
        <div className='mb-6 flex flex-wrap items-end gap-3'>
          <select value={statusFilter} onChange={(e) => { setStatusFilter(e.target.value); setPage(1); }} className={selectClass} aria-label='Filter by status'>
            {STATUS_FILTERS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
          <label className='text-xs text-muted'>
            Document date from
            <input type='date' value={from} max={to || undefined} onChange={(e) => { setFrom(e.target.value); setPage(1); }} className={`mt-1 block ${selectClass}`} />
          </label>
          <label className='text-xs text-muted'>
            to
            <input type='date' value={to} min={from || undefined} onChange={(e) => { setTo(e.target.value); setPage(1); }} className={`mt-1 block ${selectClass}`} />
          </label>
          <select value={sort} onChange={(e) => { setSort(e.target.value); setPage(1); }} className={selectClass} aria-label='Sort documents'>
            {SORTS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
          {hasFilters && (
            <button
              type='button'
              onClick={() => { setStatusFilter(''); setSearchQuery(''); setFrom(''); setTo(''); setPage(1); }}
              className='px-1 py-2 text-sm text-primary hover:underline'
            >
              Clear filters
            </button>
          )}
        </div>

        {/* Documents list */}
        {list.data === null && !list.error ? (
          <div className='flex items-center justify-center py-20'>
            <div className='h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent' />
          </div>
        ) : list.data === null ? (
          <div className='rounded-xl border border-red-500/30 bg-red-500/5 py-12 text-center'>
            <p className='text-foreground'>{list.error}</p>
            <button type='button' onClick={reloadDocuments} className='btn-ghost mt-4'>
              Try again
            </button>
          </div>
        ) : documents.length ? (
          <>
            <div className={`space-y-3 ${list.loading ? 'opacity-60' : ''}`}>
              {documents.map((document) => (
                <DocumentRow key={document._id} document={document} />
              ))}
            </div>

            {totalPages > 1 && (
              <div className='mt-6 flex items-center justify-center gap-2'>
                <button onClick={() => setPage(Math.max(1, page - 1))} disabled={page === 1} className='rounded-lg border border-border px-3 py-1.5 text-sm disabled:opacity-50'>
                  Previous
                </button>
                <span className='text-sm text-muted'>Page {page} of {totalPages}</span>
                <button onClick={() => setPage(Math.min(totalPages, page + 1))} disabled={page === totalPages} className='rounded-lg border border-border px-3 py-1.5 text-sm disabled:opacity-50'>
                  Next
                </button>
              </div>
            )}
          </>
        ) : (
          <div className='rounded-xl border border-dashed border-border py-16 text-center'>
            <p className='text-lg text-muted'>{hasFilters ? 'No documents match these filters' : 'No documents yet'}</p>
            <p className='mt-2 text-sm text-muted'>
              {hasFilters ? 'Try a different status, date range or search' : 'Upload a receipt, invoice or bill to get started'}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

function DocumentRow({ document }: { document: DocumentListItem }) {
  const badge = describeStatus(document);
  const processing = isInFlight(document.status, document.createdAt);
  const current = document.current;
  const merchant = current?.merchant?.name;
  const filename = document.source?.originalFilename;
  const amount = current?.totals?.totalIncludingGstCents ?? current?.totals?.amountDueCents ?? null;
  const errors = document.validation?.errors?.length ?? 0;
  const warnings = document.validation?.warnings?.length ?? 0;
  const failed = document.status === EDocumentStatus.FAILED;

  const details = [
    current?.invoice?.issueDate ? `Dated ${formatDate(current.invoice.issueDate)}` : null,
    current?.documentType ? DOCUMENT_TYPE_LABELS[current.documentType] ?? null : null,
    current?.category ? expenseCategoryLabel(current.category) : null,
    `Uploaded ${formatDate(document.createdAt)}`,
  ].filter(Boolean);

  return (
    <Link
      href={`/bills/receipts/${document._id}`}
      className='flex items-center justify-between gap-3 rounded-xl border border-border bg-card p-4 transition-all hover:border-primary/30 hover:shadow-md'
    >
      <div className='min-w-0 flex-1'>
        <div className='flex flex-wrap items-center gap-2'>
          <p className='truncate font-semibold text-foreground'>{merchant || filename || 'Untitled document'}</p>
          <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${badge.className}`}>
            {processing && <Loader2 className='h-3 w-3 animate-spin' aria-hidden />}
            {badge.label}
          </span>
          {document.duplicate && document.status !== EDocumentStatus.DUPLICATE && (
            <span className='rounded-full bg-orange-500/10 px-2 py-0.5 text-xs font-medium text-orange-600'>Duplicate flagged</span>
          )}
          {document.billId && <span className='rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary'>Bill saved</span>}
        </div>
        <p className='mt-1 text-sm text-muted'>{details.join(' \u00B7 ')}</p>
        {merchant && filename && <p className='mt-0.5 truncate text-xs text-muted'>{filename}</p>}
        {failed && document.failure?.message && <p className='mt-1 text-sm text-red-500'>{document.failure.message}</p>}
        {!failed && (errors > 0 || warnings > 0) && (
          <p className='mt-1 text-xs text-amber-600'>
            {[errors > 0 ? `${errors} issue${errors === 1 ? '' : 's'} to check` : null, warnings > 0 ? `${warnings} warning${warnings === 1 ? '' : 's'}` : null]
              .filter(Boolean)
              .join(' \u00B7 ')}
          </p>
        )}
      </div>
      <div className='flex shrink-0 items-center gap-2'>
        {amount !== null && <p className='text-lg font-bold text-foreground'>{formatCents(amount)}</p>}
        <ChevronRight className='h-4 w-4 text-muted' aria-hidden />
      </div>
    </Link>
  );
}
