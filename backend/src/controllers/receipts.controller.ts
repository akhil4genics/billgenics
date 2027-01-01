import { Response } from 'express';
import { z } from 'zod';
import mongoose from 'mongoose';
import { AuthRequest } from '../middleware/auth';
import Bill, { EBillStatus } from '../models/Bill';
import MerchantProfile from '../models/MerchantProfile';
import ReceiptDocument, { EDocumentStatus, IN_PROGRESS_STATUSES, type IReceiptDocument } from '../models/ReceiptDocument';
import ReceiptUsage from '../models/ReceiptUsage';
import { EExpenseCategory } from '../shared/types';
import { upsertBillForDocument } from '../lib/receipts/billSync';
import { usagePeriod } from '../lib/receipts/config';
import { getPipelineDeps } from '../lib/receipts/deps';
import { ACCEPTED_CONTENT_TYPES } from '../lib/receipts/fileType';
import { buildEnrichment, evaluateExtraction, processDocument, touchMerchantProfile } from '../lib/receipts/pipeline';
import { enqueueDocument } from '../lib/receipts/queue';
import { GST_TREATMENTS, normaliseDescription, type Extraction } from '../lib/receipts/schema';
import { documentKey } from '../lib/receipts/storage';

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heic',
  'application/pdf': 'pdf',
};

const REVIEWABLE = [EDocumentStatus.COMPLETED, EDocumentStatus.NEEDS_REVIEW, EDocumentStatus.DUPLICATE];

// Fields never sent to the client: internal locks/fingerprints and the raw storage key.
const HIDDEN = '-lockExpiresAt -dedupe -source.key -__v';
const LIST_FIELDS =
  'status source.originalFilename source.detectedType source.pageCount failure duplicate billId createdAt completedAt reviewedAt ' +
  'current.merchant.name current.invoice.issueDate current.totals.totalIncludingGstCents current.totals.amountDueCents current.totals.gstCents ' +
  'current.category current.documentType validation.status validation.errors validation.warnings enrichment.merchantCanonicalName';

function sendError(res: Response, status: number, code: string, error: string, details?: unknown): void {
  res.status(status).json({ error, code, ...(details ? { details } : {}) });
}

function handleError(res: Response, error: unknown, context: string): void {
  if (error instanceof z.ZodError) {
    sendError(res, 400, 'VALIDATION_FAILED', 'Validation failed', error.issues);
    return;
  }
  // Name only: driver and validation messages can quote field values from a document.
  console.error(`${context}:`, (error as Error).name);
  sendError(res, 500, 'INTERNAL_ERROR', 'Something went wrong. Please try again.');
}

/** Every lookup is scoped to the caller: a document ID from another account is indistinguishable from a missing one. */
function findOwned(req: AuthRequest, projection = HIDDEN) {
  return ReceiptDocument.findOne({ _id: req.params.documentId, userId: req.user!.id }).select(projection);
}

async function currentUsage(userId: string) {
  const period = usagePeriod();
  const usage = await ReceiptUsage.findOne({ userId, period }).lean();
  return { period, documents: usage?.documents ?? 0 };
}

/* ─── Upload ─────────────────────────────────────────────────────────────── */

const uploadUrlSchema = z.object({
  filename: z.string().min(1).max(200),
  contentType: z.string().refine((type) => ACCEPTED_CONTENT_TYPES.includes(type), 'Unsupported file type'),
  size: z.number().int().positive(),
});

export async function createUploadUrl(req: AuthRequest, res: Response): Promise<void> {
  try {
    const userId = req.user!.id;
    const { config, storage } = getPipelineDeps();
    if (!config.enabled) return sendError(res, 503, 'RECEIPT_AI_DISABLED', 'Document processing is currently unavailable');

    const input = uploadUrlSchema.parse(req.body);
    if (input.size > config.maxFileSizeBytes) {
      return sendError(res, 413, 'FILE_TOO_LARGE', `Files must be ${Math.round(config.maxFileSizeBytes / 1048576)} MB or smaller`);
    }

    // Early, friendly check. The binding check is the atomic reservation in the worker.
    const [usage, pending] = await Promise.all([
      currentUsage(userId),
      ReceiptDocument.countDocuments({
        userId,
        usageCounted: false,
        status: { $in: [EDocumentStatus.UPLOADED, EDocumentStatus.QUEUED, ...IN_PROGRESS_STATUSES] },
        createdAt: { $gte: new Date(Date.now() - 60 * 60 * 1000) },
      }),
    ]);
    if (usage.documents + pending >= config.monthlyLimit) {
      return sendError(res, 429, 'MONTHLY_LIMIT_EXCEEDED', `You have reached this month's limit of ${config.monthlyLimit} documents`);
    }

    const documentId = new mongoose.Types.ObjectId();
    const key = documentKey(userId, documentId.toString(), EXTENSIONS[input.contentType]);
    await ReceiptDocument.create({
      _id: documentId,
      userId,
      status: EDocumentStatus.UPLOADED,
      source: { key, originalFilename: input.filename, declaredContentType: input.contentType, sizeBytes: input.size },
      timeline: [{ status: EDocumentStatus.UPLOADED, at: new Date() }],
    });

    const uploadUrl = await storage.presignUpload(key, input.contentType);
    res.status(201).json({ success: true, data: { documentId, uploadUrl, contentType: input.contentType, expiresInSeconds: 300 } });
  } catch (error) {
    handleError(res, error, 'Error creating document upload URL');
  }
}

const confirmSchema = z.object({ documentId: z.string().regex(/^[a-f0-9]{24}$/) });

/**
 * Confirms that the file has been uploaded. Idempotent: the document ID is the idempotency key.
 * In deployed stages the S3 event has usually queued the document already; in local
 * development (no queue) processing runs inline here.
 */
export async function confirmUpload(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { documentId } = confirmSchema.parse(req.body);
    const deps = getPipelineDeps();
    const document = await ReceiptDocument.findOne({ _id: documentId, userId: req.user!.id }).select('status source.key');
    if (!document) return sendError(res, 404, 'NOT_FOUND', 'Document not found');

    if (document.status === EDocumentStatus.UPLOADED) {
      if (!(await deps.storage.head(document.source.key))) {
        return sendError(res, 409, 'FILE_NOT_UPLOADED', 'The file has not finished uploading');
      }
      const now = new Date();
      await ReceiptDocument.updateOne(
        { _id: documentId, status: EDocumentStatus.UPLOADED },
        { $set: { status: EDocumentStatus.QUEUED, queuedAt: now }, $push: { timeline: { status: EDocumentStatus.QUEUED, at: now } } }
      );
    }

    if (deps.config.queueMode === 'inline') await processDocument(documentId, deps);

    const fresh = await ReceiptDocument.findById(documentId).select('status failure').lean();
    res.status(202).json({ success: true, data: { documentId, status: fresh?.status, failure: fresh?.failure ?? null } });
  } catch (error) {
    handleError(res, error, 'Error confirming document upload');
  }
}

/* ─── Read ───────────────────────────────────────────────────────────────── */

const SORT_FIELDS: Record<string, string> = {
  createdAt: 'createdAt',
  date: 'current.invoice.issueDate',
  total: 'current.totals.totalIncludingGstCents',
  merchant: 'current.merchant.name',
};

export async function listDocuments(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { status, q, from, to, sort = 'createdAt', order = 'desc', page = '1', limit = '20' } = req.query as Record<string, string>;
    const filter: Record<string, unknown> = { userId: req.user!.id };

    if (status) {
      const statuses = status.split(',').filter((s) => (Object.values(EDocumentStatus) as string[]).includes(s));
      if (statuses.length > 0) filter.status = { $in: statuses };
    }
    if (q && q.trim()) {
      filter['current.merchant.name'] = { $regex: q.trim().slice(0, 80).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    }
    const isoDate = /^\d{4}-\d{2}-\d{2}$/;
    if ((from && isoDate.test(from)) || (to && isoDate.test(to))) {
      filter['current.invoice.issueDate'] = { ...(from && isoDate.test(from) ? { $gte: from } : {}), ...(to && isoDate.test(to) ? { $lte: to } : {}) };
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const sortField = SORT_FIELDS[sort] ?? 'createdAt';

    const [documents, total] = await Promise.all([
      ReceiptDocument.find(filter)
        .select(LIST_FIELDS)
        .sort({ [sortField]: order === 'asc' ? 1 : -1, _id: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
      ReceiptDocument.countDocuments(filter),
    ]);
    res.json({ success: true, data: { documents, total, page: pageNum, limit: limitNum } });
  } catch (error) {
    handleError(res, error, 'Error listing documents');
  }
}

export async function getDocument(req: AuthRequest, res: Response): Promise<void> {
  try {
    // The storage key is needed to sign a preview URL, so it is selected here and stripped below.
    const document = await findOwned(req, '-lockExpiresAt -dedupe -__v').lean();
    if (!document) return sendError(res, 404, 'NOT_FOUND', 'Document not found');

    const { storage } = getPipelineDeps();
    const { key, ...source } = document.source;
    const previewUrl = await storage.presignDownload(key).catch(() => null);
    res.json({ success: true, data: { ...document, source, previewUrl } });
  } catch (error) {
    handleError(res, error, 'Error getting document');
  }
}

export async function getDocumentStatus(req: AuthRequest, res: Response): Promise<void> {
  try {
    const document = await findOwned(req, 'status failure duplicate.kind billId attempts updatedAt').lean();
    if (!document) return sendError(res, 404, 'NOT_FOUND', 'Document not found');
    res.json({ success: true, data: document });
  } catch (error) {
    handleError(res, error, 'Error getting document status');
  }
}

/* ─── Corrections ────────────────────────────────────────────────────────── */

const cents = z.number().int().min(-100_000_000).max(100_000_000).nullable();
const shortText = (max: number) => z.string().trim().max(max).nullable();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable();

const patchSchema = z
  .object({
    merchant: z.object({ name: shortText(200), abn: shortText(20), address: shortText(400), suburb: shortText(80), state: shortText(10), postcode: shortText(10) }).partial(),
    invoice: z.object({ invoiceNumber: shortText(80), receiptNumber: shortText(80), issueDate: isoDate, dueDate: isoDate }).partial(),
    payment: z.object({ paymentMethod: shortText(50) }).partial(),
    totals: z
      .object({
        subtotalExcludingGstCents: cents,
        gstCents: cents,
        totalIncludingGstCents: cents,
        discountCents: cents,
        surchargeCents: cents,
        roundingCents: cents,
        amountPaidCents: cents,
        amountDueCents: cents,
        previousBalanceCents: cents,
      })
      .partial(),
    items: z
      .array(
        z.object({
          description: z.string().trim().min(1).max(300),
          quantity: z.number().nullable().default(null),
          unit: shortText(20).default(null),
          unitPriceCents: cents.default(null),
          discountCents: cents.default(null),
          totalCents: cents,
          gstCents: cents.default(null),
          gstTreatment: z.enum(GST_TREATMENTS).default('unknown'),
          category: z.nativeEnum(EExpenseCategory).nullable().default(null),
          productCode: shortText(60).default(null),
        })
      )
      .max(500),
    category: z.nativeEnum(EExpenseCategory),
    businessExpenseConfirmed: z.boolean(),
  })
  .partial()
  .strict();

type Patch = z.infer<typeof patchSchema>;

const blankToNull = <T>(value: T): T | null => (value === '' ? null : value);

/** Apply user edits on top of the current values and list every path that now differs from the AI extraction. */
export function applyCorrections(current: Extraction, original: Extraction, patch: Patch): { next: Extraction; correctedFields: string[] } {
  const next: Extraction = structuredClone(current);
  for (const section of ['merchant', 'invoice', 'payment', 'totals'] as const) {
    const changes = patch[section];
    if (!changes) continue;
    for (const [field, value] of Object.entries(changes)) {
      if (value !== undefined) (next[section] as Record<string, unknown>)[field] = blankToNull(value);
    }
  }
  if (next.merchant.abn) next.merchant.abn = next.merchant.abn.replace(/\s/g, '');
  if (patch.items) {
    next.items = patch.items.map((item) => ({
      ...item,
      normalisedDescription: normaliseDescription(item.description),
      subcategory: null,
      sourcePage: null,
    }));
  }
  if (patch.category) next.category = patch.category;

  const correctedFields: string[] = [];
  for (const section of ['merchant', 'invoice', 'payment', 'totals'] as const) {
    for (const field of Object.keys(next[section])) {
      const a = (next[section] as Record<string, unknown>)[field];
      const b = (original[section] as Record<string, unknown>)[field];
      if (a !== b) correctedFields.push(`${section}.${field}`);
    }
  }
  const comparable = (items: Extraction['items']) =>
    JSON.stringify(items.map((i) => [i.description, i.quantity, i.unit, i.productCode, i.unitPriceCents, i.totalCents, i.gstCents, i.gstTreatment, i.discountCents]));
  if (comparable(next.items) !== comparable(original.items)) correctedFields.push('items');
  if (patch.category) correctedFields.push('category');
  return { next, correctedFields };
}

export async function updateDocument(req: AuthRequest, res: Response): Promise<void> {
  try {
    const patch = patchSchema.parse(req.body);
    const document = await findOwned(req, '-__v');
    if (!document) return sendError(res, 404, 'NOT_FOUND', 'Document not found');
    if (!REVIEWABLE.includes(document.status) || !document.current || !document.extraction) {
      return sendError(res, 409, 'NOT_EDITABLE', 'This document cannot be edited in its current state');
    }

    const { next, correctedFields } = applyCorrections(document.current, document.extraction, patch);
    const categoryChosen = !!patch.category || document.correctedFields.includes('category');
    const evaluation = await evaluateExtraction(document.userId, next, {
      notes: document.enrichment?.notes,
      keepCategory: categoryChosen,
      userReviewed: !!document.reviewedAt,
    });

    document.current = evaluation.current;
    document.correctedFields = [...new Set([...correctedFields, ...(categoryChosen ? ['category'] : [])])];
    document.validation = evaluation.validation;
    document.enrichment = { ...buildEnrichment(evaluation, document.enrichment?.notes), ...(categoryChosen ? { categorySource: 'user_correction' } : {}) };
    document.dedupe = evaluation.fingerprints;
    if (patch.businessExpenseConfirmed !== undefined) document.businessExpenseConfirmed = patch.businessExpenseConfirmed;
    await document.save();

    // Remember the user's choice for this merchant so the next document is categorised the same way.
    if (patch.category && evaluation.merchant) {
      await MerchantProfile.updateOne(
        { userId: document.userId, merchantKey: evaluation.merchant.key },
        {
          $set: { preferredCategory: patch.category },
          $setOnInsert: { displayName: evaluation.merchant.canonicalName ?? evaluation.current.merchant.name ?? evaluation.merchant.key },
        },
        { upsert: true }
      );
    }

    // A bill that already exists follows the corrections, as long as it can still be represented.
    if (document.billId && evaluation.current.missingFields.length === 0) {
      await upsertBillForDocument(document, evaluation.current);
    }

    res.json({ success: true, data: strip(document) });
  } catch (error) {
    handleError(res, error, 'Error updating document');
  }
}

function strip(document: IReceiptDocument) {
  const { lockExpiresAt: _lock, dedupe: _dedupe, __v: _v, source, ...rest } = document.toObject() as Record<string, unknown> & { source: Record<string, unknown> };
  const { key: _key, ...safeSource } = source;
  return { ...rest, source: safeSource };
}

const confirmReviewSchema = z.object({ keepDuplicate: z.boolean().optional() }).strict();

/** The user has checked the document: save it as a bill. Unresolved validation issues stay visible on the record. */
export async function confirmDocument(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { keepDuplicate } = confirmReviewSchema.parse(req.body ?? {});
    const document = await findOwned(req, '-__v');
    if (!document) return sendError(res, 404, 'NOT_FOUND', 'Document not found');
    if (!REVIEWABLE.includes(document.status) || !document.current) {
      return sendError(res, 409, 'NOT_CONFIRMABLE', 'This document cannot be confirmed in its current state');
    }
    // Once the user has chosen to keep a suspected duplicate, later confirms don't ask again.
    if (document.duplicate && !keepDuplicate && !document.reviewedAt) {
      return sendError(res, 409, 'DUPLICATE_UNRESOLVED', 'This looks like a duplicate. Confirm with keepDuplicate to save it anyway.');
    }

    const evaluation = await evaluateExtraction(document.userId, document.current, {
      notes: document.enrichment?.notes,
      keepCategory: true,
      userReviewed: true,
    });
    if (evaluation.current.missingFields.length > 0) {
      return sendError(res, 422, 'MISSING_REQUIRED_FIELDS', 'Merchant, date and total are required before saving', evaluation.current.missingFields);
    }

    const firstConfirmation = !document.reviewedAt;
    document.current = evaluation.current;
    document.validation = evaluation.validation;
    document.reviewedAt = new Date();
    document.status = EDocumentStatus.COMPLETED;
    document.timeline.push({ status: EDocumentStatus.COMPLETED, at: new Date() });
    document.billId = await upsertBillForDocument(document, evaluation.current);
    await document.save();
    if (firstConfirmation) await touchMerchantProfile(document.userId, evaluation);

    res.json({ success: true, data: strip(document) });
  } catch (error) {
    handleError(res, error, 'Error confirming document');
  }
}

/* ─── Reprocess / delete ─────────────────────────────────────────────────── */

const reprocessSchema = z.object({ force: z.boolean().optional() }).strict();

export async function reprocessDocument(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { force = false } = reprocessSchema.parse(req.body ?? {});
    const deps = getPipelineDeps();
    const owned = await findOwned(req, 'status failure').lean();
    if (!owned) return sendError(res, 404, 'NOT_FOUND', 'Document not found');
    if (owned.status === EDocumentStatus.FAILED && owned.failure && !owned.failure.retryable) {
      return sendError(res, 409, 'NOT_RETRYABLE', 'This file cannot be processed. Upload a different file instead.');
    }

    // Atomic state change: a double-click or a second tab cannot queue the same document twice.
    const now = new Date();
    const queued = await ReceiptDocument.findOneAndUpdate(
      { _id: req.params.documentId, userId: req.user!.id, status: { $in: [EDocumentStatus.FAILED, EDocumentStatus.NEEDS_REVIEW] } },
      { $set: { status: EDocumentStatus.QUEUED, queuedAt: now, attempts: 0, failure: null }, $push: { timeline: { status: EDocumentStatus.QUEUED, at: now } } },
      { new: true }
    ).select('status');
    if (!queued) return sendError(res, 409, 'NOT_REPROCESSABLE', 'Only failed documents or documents awaiting review can be reprocessed');

    if (deps.config.queueMode === 'inline' || !deps.config.queueUrl) {
      await processDocument(req.params.documentId, deps, { force });
    } else {
      await enqueueDocument(deps.config.queueUrl, req.params.documentId, force);
    }
    const fresh = await ReceiptDocument.findById(req.params.documentId).select('status failure').lean();
    res.status(202).json({ success: true, data: { documentId: req.params.documentId, status: fresh?.status, failure: fresh?.failure ?? null } });
  } catch (error) {
    handleError(res, error, 'Error reprocessing document');
  }
}

/** Permanently removes the stored file and the extraction. The bill is kept unless deleteBill=true. */
export async function deleteDocument(req: AuthRequest, res: Response): Promise<void> {
  try {
    const document = await findOwned(req, 'source.key billId userId');
    if (!document) return sendError(res, 404, 'NOT_FOUND', 'Document not found');

    const { storage } = getPipelineDeps();
    // File first: if this fails the record remains and the user can retry, rather than orphaning a financial document.
    await storage.delete(document.source.key);
    if (document.billId) {
      await Bill.updateOne(
        { _id: document.billId, userId: document.userId },
        req.query.deleteBill === 'true' ? { $set: { status: EBillStatus.DELETED }, $unset: { receiptDocumentId: 1 } } : { $unset: { receiptDocumentId: 1 } }
      );
    }
    await ReceiptDocument.deleteOne({ _id: document._id, userId: document.userId });
    res.json({ success: true });
  } catch (error) {
    handleError(res, error, 'Error deleting document');
  }
}

/* ─── Usage ──────────────────────────────────────────────────────────────── */

export async function getProcessingUsage(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { config } = getPipelineDeps();
    const period = usagePeriod();
    const history = await ReceiptUsage.find({ userId: req.user!.id }).sort({ period: -1 }).limit(12).select('-_id period documents aiCalls inputTokens outputTokens estimatedCostUsd').lean();
    const current = history.find((row) => row.period === period) ?? { period, documents: 0, aiCalls: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 };
    res.json({
      success: true,
      data: {
        enabled: config.enabled,
        period,
        limit: config.monthlyLimit,
        used: current.documents,
        remaining: Math.max(0, config.monthlyLimit - current.documents),
        maxFileSizeBytes: config.maxFileSizeBytes,
        maxPages: config.maxPages,
        current,
        history,
        costNote: 'Estimated from token counts and list prices; not a bill.',
      },
    });
  } catch (error) {
    handleError(res, error, 'Error getting usage');
  }
}
