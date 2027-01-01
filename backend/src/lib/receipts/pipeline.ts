/**
 * Document processing pipeline:
 *   claim → preprocess → (quota) → extract → validate → [correct → revalidate] → dedupe → save
 *
 * Safe under at-least-once delivery: a document is claimed atomically, every
 * write is idempotent, and a redelivered message for a finished document is a no-op.
 */
import { Types } from 'mongoose';
import Bill, { EBillStatus } from '../../models/Bill';
import MerchantProfile from '../../models/MerchantProfile';
import ReceiptDocument, { EDocumentStatus, IN_PROGRESS_STATUSES, type IDocumentDuplicate, type IReceiptDocument } from '../../models/ReceiptDocument';
import ReceiptUsage from '../../models/ReceiptUsage';
import { EExpenseCategory } from '../../shared/types';
import { isValidAbn } from './abn';
import { upsertBillForDocument } from './billSync';
import { categoriseDocument, categoriseItem, type CategorySource } from './categories';
import { estimateCostUsd, usagePeriod, type ReceiptConfig } from './config';
import { compareFingerprints, computeFingerprints, sha256, type Fingerprints } from './duplicates';
import { matchMerchant, type MerchantMatch } from './merchants';
import { DocumentRejectedError, preprocessDocument } from './preprocess';
import { PROMPT_VERSION } from './prompt';
import { ProviderError, type DocumentAIProvider, type DocumentInput } from './provider';
import { InvalidExtractionError, NotFinancialDocumentError, SCHEMA_VERSION, computeMissingFields, normaliseExtraction, type Extraction } from './schema';
import type { DocumentStorage } from './storage';
import { computeElectricityMetrics, type ElectricityMetrics } from './utility';
import { CORRECTABLE_CODES, validateExtraction, type ValidationResult } from './validation';

export interface PipelineDeps {
  storage: DocumentStorage;
  provider: DocumentAIProvider;
  /** Optional second provider. Only used when RECEIPT_FALLBACK_ENABLED=true. */
  fallbackProvider?: DocumentAIProvider;
  config: ReceiptConfig;
}

export interface ProcessOptions {
  /** SQS ApproximateReceiveCount, when driven by the queue. */
  receiveCount?: number;
  /** Ignore the cached extraction and call the model again. */
  force?: boolean;
}

export type PipelineOutcome = 'processed' | 'skipped' | 'retry';

// Longer than the worker timeout, so a lock only expires if the worker died.
const LOCK_MS = 5 * 60 * 1000;

/** A terminal failure with a stable code. `retryable` tells the UI whether "try again" can help. */
export class PipelineFailure extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable: boolean
  ) {
    super(message);
    this.name = 'PipelineFailure';
  }
}

/* ─── Enrichment + validation (shared by the worker and user edits) ─────── */

export interface Evaluation {
  current: Extraction;
  validation: ValidationResult;
  merchant: MerchantMatch | null;
  categorySource: CategorySource;
  electricity: ElectricityMetrics | null;
  fingerprints: Fingerprints;
}

export interface EvaluateOptions {
  notes?: string[];
  /** Keep the category already on the extraction (a user just chose it). */
  keepCategory?: boolean;
  userReviewed?: boolean;
  today?: Date;
}

export async function evaluateExtraction(userId: Types.ObjectId | string, extraction: Extraction, options: EvaluateOptions = {}): Promise<Evaluation> {
  const current: Extraction = structuredClone(extraction);
  const merchant = matchMerchant(current.merchant.name, current.merchant.legalName);
  const profile = merchant ? await MerchantProfile.findOne({ userId, merchantKey: merchant.key }).lean() : null;

  let categorySource: CategorySource = 'user_preference';
  if (!options.keepCategory || !current.category) {
    const decision = categoriseDocument({
      userPreference: (profile?.preferredCategory as EExpenseCategory | undefined) ?? null,
      merchant,
      modelCategory: extraction.category,
      documentType: current.documentType,
      text: [current.merchant.name, current.summary, ...current.items.slice(0, 40).map((item) => item.description)].filter(Boolean).join(' '),
    });
    current.category = decision.category;
    categorySource = decision.source;
  }
  for (const item of current.items) {
    item.category = item.category ?? categoriseItem(item.description, current.category!);
  }
  current.missingFields = computeMissingFields(current);

  const validation = validateExtraction(current, { notes: options.notes, userReviewed: options.userReviewed, today: options.today });

  // The same brand legitimately trades under several ABNs (franchises), so this is a prompt to look, not an error.
  const abn = current.merchant.abn;
  if (profile && abn && isValidAbn(abn) && profile.abns.length > 0 && !profile.abns.includes(abn)) {
    validation.warnings.push({
      code: 'ABN_DIFFERS_FROM_PREVIOUS',
      message: 'This ABN differs from the one on earlier documents from the same merchant',
      field: 'merchant.abn',
    });
  }
  current.requiresReview = validation.requiresReview;

  return {
    current,
    validation,
    merchant,
    categorySource,
    electricity: computeElectricityMetrics(current),
    fingerprints: computeFingerprints(current, merchant?.key ?? null),
  };
}

export function buildEnrichment(evaluation: Evaluation, notes: string[] = []) {
  return {
    merchantKey: evaluation.merchant?.key ?? null,
    merchantCanonicalName: evaluation.merchant?.canonicalName ?? null,
    merchantSource: evaluation.merchant?.source ?? null,
    category: evaluation.current.category ?? EExpenseCategory.OTHER,
    categorySource: evaluation.categorySource,
    electricity: evaluation.electricity,
    notes,
  };
}

/** Record that this user has a confirmed document from this merchant. */
export async function touchMerchantProfile(userId: Types.ObjectId | string, evaluation: Evaluation): Promise<void> {
  if (!evaluation.merchant || !evaluation.current.merchant.name) return;
  const abn = evaluation.current.merchant.abn;
  await MerchantProfile.updateOne(
    { userId, merchantKey: evaluation.merchant.key },
    {
      $setOnInsert: { displayName: evaluation.merchant.canonicalName ?? evaluation.current.merchant.name },
      $set: { lastSeenAt: new Date() },
      $inc: { documentCount: 1 },
      ...(abn && isValidAbn(abn) ? { $addToSet: { abns: abn } } : {}),
    },
    { upsert: true }
  );
}

/* ─── Duplicate lookup ───────────────────────────────────────────────────── */

export async function findDuplicate(document: Pick<IReceiptDocument, '_id' | 'userId'>, evaluation: Evaluation): Promise<IDocumentDuplicate | null> {
  const { fingerprints, current, merchant } = evaluation;
  const or: Record<string, string>[] = [];
  if (fingerprints.strict) or.push({ 'dedupe.strict': fingerprints.strict });
  if (fingerprints.loose) or.push({ 'dedupe.loose': fingerprints.loose });

  if (or.length > 0) {
    const earlier = await ReceiptDocument.find({
      userId: document.userId,
      _id: { $ne: document._id },
      status: { $in: [EDocumentStatus.COMPLETED, EDocumentStatus.NEEDS_REVIEW] },
      $or: or,
    })
      .select('dedupe billId')
      .sort({ _id: 1 })
      .limit(10)
      .lean();

    let possible: IDocumentDuplicate | null = null;
    for (const other of earlier) {
      const verdict = compareFingerprints(fingerprints, {
        strict: other.dedupe?.strict ?? null,
        loose: other.dedupe?.loose ?? null,
        items: other.dedupe?.items ?? null,
        time: other.dedupe?.time ?? null,
        documentNumber: other.dedupe?.documentNumber ?? null,
      });
      if (!verdict) continue;
      const match = { kind: verdict.kind, reason: verdict.reason, ofDocumentId: other._id as Types.ObjectId, ofBillId: other.billId ?? undefined };
      if (verdict.kind === 'confirmed') return match;
      possible = possible ?? match;
    }
    if (possible) return possible;
  }

  // Bills entered by hand or through the legacy scanner have no fingerprints: compare on merchant, day and total.
  const totalCents = current.totals.totalIncludingGstCents ?? current.totals.amountDueCents;
  if (merchant && current.invoice.issueDate && totalCents !== null) {
    const day = Date.parse(`${current.invoice.issueDate}T00:00:00.000Z`);
    const bills = await Bill.find({
      userId: document.userId,
      status: EBillStatus.ACTIVE,
      receiptDocumentId: { $exists: false },
      total: totalCents / 100,
      // Manually entered dates may be stored in local time: allow a day either side.
      date: { $gte: new Date(day - 86_400_000), $lte: new Date(day + 86_400_000) },
    })
      .select('storeName')
      .limit(10)
      .lean();
    const match = bills.find((bill) => matchMerchant(bill.storeName)?.key === merchant.key);
    if (match) return { kind: 'possible', reason: 'matches_existing_bill', ofBillId: match._id as Types.ObjectId };
  }
  return null;
}

/* ─── Quota ──────────────────────────────────────────────────────────────── */

/** Atomically take one document from the user's monthly allowance. */
export async function reserveQuota(userId: Types.ObjectId | string, period: string, limit: number): Promise<boolean> {
  if (limit <= 0) return false;
  try {
    await ReceiptUsage.findOneAndUpdate({ userId, period, documents: { $lt: limit } }, { $inc: { documents: 1 } }, { upsert: true });
    return true;
  } catch (error) {
    // At the limit the filter matches nothing, the upsert tries to insert, and the unique index rejects it.
    if ((error as { code?: number }).code === 11000) return false;
    throw error;
  }
}

/* ─── Pipeline ───────────────────────────────────────────────────────────── */

async function setStatus(id: unknown, status: EDocumentStatus, extra: Record<string, unknown> = {}): Promise<void> {
  await ReceiptDocument.updateOne({ _id: id }, { $set: { status, ...extra }, $push: { timeline: { status, at: new Date() } } });
}

async function claim(documentId: string): Promise<IReceiptDocument | null> {
  const now = new Date();
  return ReceiptDocument.findOneAndUpdate(
    {
      _id: documentId,
      $or: [
        { status: { $in: [EDocumentStatus.UPLOADED, EDocumentStatus.QUEUED] } },
        { status: { $in: IN_PROGRESS_STATUSES }, lockExpiresAt: { $lt: now } },
      ],
    },
    {
      $set: { status: EDocumentStatus.PREPROCESSING, lockExpiresAt: new Date(now.getTime() + LOCK_MS), startedAt: now, failure: null },
      $inc: { attempts: 1 },
      $push: { timeline: { status: EDocumentStatus.PREPROCESSING, at: now } },
    },
    { new: true }
  );
}

interface ModelRun {
  extraction: Extraction;
  raw: unknown;
  provider: DocumentAIProvider;
}

export async function processDocument(documentId: string, deps: PipelineDeps, options: ProcessOptions = {}): Promise<{ outcome: PipelineOutcome; status?: EDocumentStatus }> {
  const { config, storage } = deps;
  const started = Date.now();

  const document = await claim(documentId);
  if (!document) {
    const existing = await ReceiptDocument.findById(documentId).select('status').lean();
    if (!existing) return { outcome: 'skipped' }; // deleted while queued
    // Another worker holds a live lock: let the queue redeliver later rather than double-processing.
    if (IN_PROGRESS_STATUSES.includes(existing.status)) return { outcome: 'retry', status: existing.status };
    return { outcome: 'skipped', status: existing.status };
  }

  const finish = async (status: EDocumentStatus, fields: Record<string, unknown> = {}) => {
    await setStatus(document._id, status, { ...fields, lockExpiresAt: null, completedAt: new Date(), processingMs: Date.now() - started });
    console.log(JSON.stringify({ event: 'document_processed', documentId, status, ms: Date.now() - started }));
    return { outcome: 'processed' as const, status };
  };

  const fail = (code: string, message: string, retryable: boolean) => {
    console.warn(JSON.stringify({ event: 'document_failed', documentId, code, retryable }));
    return finish(EDocumentStatus.FAILED, { failure: { code, message, retryable, at: new Date() } });
  };

  /** One model call, with token and cost accounting on both the document and the monthly usage row. */
  const callModel = async (provider: DocumentAIProvider, input: DocumentInput) => {
    const result = await provider.extract(input);
    const cost = estimateCostUsd(result.modelId, result.usage.inputTokens, result.usage.outputTokens) ?? 0;
    const inc = { calls: 1, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, estimatedCostUsd: cost, durationMs: result.latencyMs };
    await Promise.all([
      ReceiptDocument.updateOne(
        { _id: document._id },
        {
          $inc: Object.fromEntries(Object.entries(inc).map(([key, value]) => [`ai.${key}`, value])),
          $set: { 'ai.provider': result.provider, 'ai.modelId': result.modelId, 'ai.promptVersion': result.promptVersion, 'ai.schemaVersion': SCHEMA_VERSION },
        }
      ),
      ReceiptUsage.updateOne(
        { userId: document.userId, period: document.usagePeriod ?? usagePeriod() },
        { $inc: { aiCalls: 1, inputTokens: inc.inputTokens, outputTokens: inc.outputTokens, estimatedCostUsd: cost } },
        { upsert: true }
      ),
    ]);
    return result;
  };

  try {
    if (!config.enabled) throw new PipelineFailure('RECEIPT_AI_DISABLED', 'Document processing is switched off', true);

    /* ── Preprocess ───────────────────────────────────────────────────── */
    const head = await storage.head(document.source.key);
    if (!head) throw new PipelineFailure('FILE_NOT_FOUND', 'The uploaded file was not found', false);
    if (head.size > config.maxFileSizeBytes) {
      await storage.delete(document.source.key).catch(() => undefined);
      throw new DocumentRejectedError('FILE_TOO_LARGE', 'File exceeds the maximum upload size');
    }
    const buffer = await storage.get(document.source.key);
    const fileHash = sha256(buffer);
    await ReceiptDocument.updateOne({ _id: document._id }, { $set: { 'source.sha256': fileHash, 'source.sizeBytes': buffer.length } });

    // Identical bytes already processed for this user: no need to pay for a second extraction.
    const identical = await ReceiptDocument.findOne({
      userId: document.userId,
      _id: { $lt: document._id },
      'source.sha256': fileHash,
      status: { $nin: [EDocumentStatus.FAILED, EDocumentStatus.DUPLICATE] },
    })
      .select('billId')
      .sort({ _id: 1 })
      .lean();
    if (identical) {
      return await finish(EDocumentStatus.DUPLICATE, {
        duplicate: { kind: 'confirmed', reason: 'identical_file', ofDocumentId: identical._id, ofBillId: identical.billId ?? undefined },
      });
    }

    const prepared = await preprocessDocument(buffer, { maxFileSizeBytes: config.maxFileSizeBytes, maxPages: config.maxPages });
    await ReceiptDocument.updateOne(
      { _id: document._id },
      { $set: { 'source.detectedType': prepared.kind, 'source.pageCount': prepared.pageCount, 'source.strategy': prepared.strategy } }
    );

    /* ── Extract (or reuse) ───────────────────────────────────────────── */
    const cacheKey = sha256([fileHash, deps.provider.name, deps.provider.modelId, PROMPT_VERSION, SCHEMA_VERSION].join('|'));
    const baseInput: DocumentInput = { parts: prepared.parts, strategy: prepared.strategy, pageCount: prepared.pageCount };
    let run: ModelRun | null = null;
    let extraction: Extraction;
    let cacheHit = false;

    if (!options.force && document.extraction && document.ai.cacheKey === cacheKey) {
      // Same file, model, prompt and schema as last time: the answer cannot change at temperature 0.
      extraction = document.extraction;
      cacheHit = true;
    } else {
      if (!document.usageCounted) {
        const period = usagePeriod();
        if (!(await reserveQuota(document.userId, period, config.monthlyLimit))) {
          throw new PipelineFailure('MONTHLY_LIMIT_EXCEEDED', `Monthly limit of ${config.monthlyLimit} documents reached`, true);
        }
        document.usageCounted = true;
        document.usagePeriod = period;
        await ReceiptDocument.updateOne({ _id: document._id }, { $set: { usageCounted: true, usagePeriod: period } });
      }

      await setStatus(document._id, EDocumentStatus.EXTRACTING);

      const extractWith = async (provider: DocumentAIProvider): Promise<ModelRun> => {
        let result = await callModel(provider, baseInput);
        if (result.stopReason === 'truncated') {
          // Long receipts can outgrow the default budget. One retry with more room; never save a partial list.
          const larger = Math.min(provider.maxOutputTokens, config.maxOutputTokens * 2);
          if (larger <= config.maxOutputTokens) throw new PipelineFailure('AI_OUTPUT_TRUNCATED', 'The document is too long to extract in one pass', false);
          result = await callModel(provider, { ...baseInput, maxOutputTokens: larger, compact: true });
          if (result.stopReason === 'truncated') throw new PipelineFailure('AI_OUTPUT_TRUNCATED', 'The document is too long to extract in one pass', false);
        }
        if (result.stopReason === 'refused') throw new PipelineFailure('AI_REFUSED', 'The document could not be processed', false);
        try {
          return { extraction: normaliseExtraction(result.raw), raw: result.raw, provider };
        } catch (error) {
          if (!(error instanceof InvalidExtractionError)) throw error;
          // Malformed output is usually a one-off: ask once more before giving up.
          const retry = await callModel(provider, baseInput);
          if (retry.stopReason !== 'complete') throw new PipelineFailure('AI_INVALID_OUTPUT', 'The extraction result was not usable', true);
          try {
            return { extraction: normaliseExtraction(retry.raw), raw: retry.raw, provider };
          } catch (second) {
            if (second instanceof InvalidExtractionError) throw new PipelineFailure('AI_INVALID_OUTPUT', 'The extraction result was not usable', true);
            throw second;
          }
        }
      };

      try {
        run = await extractWith(deps.provider);
      } catch (error) {
        const primaryGaveUp = error instanceof PipelineFailure || (error instanceof ProviderError && !error.retryable);
        if (!(primaryGaveUp && config.fallbackEnabled && deps.fallbackProvider)) throw error;
        run = await extractWith(deps.fallbackProvider);
      }
      extraction = run.extraction;
    }

    /* ── Validate, with at most N targeted corrections ────────────────── */
    await setStatus(document._id, EDocumentStatus.VALIDATING);
    let evaluation = await evaluateExtraction(document.userId, extraction, { notes: prepared.notes });
    let corrections = 0;

    while (run && corrections < config.maxCorrectionAttempts) {
      const correctable = evaluation.validation.errors.filter((issue) => CORRECTABLE_CODES.has(issue.code));
      if (correctable.length === 0) break;
      corrections += 1;
      const result = await callModel(run.provider, {
        ...baseInput,
        correction: { previous: run.raw, issues: correctable.map((issue) => issue.message) },
      });
      if (result.stopReason !== 'complete') break;
      let corrected: Extraction;
      try {
        corrected = normaliseExtraction(result.raw);
      } catch {
        break;
      }
      const candidate = await evaluateExtraction(document.userId, corrected, { notes: prepared.notes });
      // Only accept a correction that actually fixes something; otherwise keep the first reading.
      if (candidate.validation.errors.length >= evaluation.validation.errors.length) break;
      evaluation = candidate;
      extraction = corrected;
      run = { ...run, raw: result.raw };
    }

    /* ── Duplicates and final state ───────────────────────────────────── */
    const duplicate = await findDuplicate(document, evaluation);
    const status =
      duplicate?.kind === 'confirmed'
        ? EDocumentStatus.DUPLICATE
        : duplicate || evaluation.validation.requiresReview
          ? EDocumentStatus.NEEDS_REVIEW
          : EDocumentStatus.COMPLETED;

    let billId: Types.ObjectId | null = document.billId ?? null;
    if (status === EDocumentStatus.COMPLETED) {
      // Only fully reconciled, non-duplicate documents become bills without a person looking at them.
      billId = await upsertBillForDocument(document, evaluation.current);
      await touchMerchantProfile(document.userId, evaluation);
    }

    return await finish(status, {
      extraction,
      current: evaluation.current,
      correctedFields: [],
      validation: evaluation.validation,
      enrichment: buildEnrichment(evaluation, prepared.notes),
      dedupe: evaluation.fingerprints,
      duplicate,
      billId,
      'ai.cacheKey': cacheKey,
      'ai.cacheHit': cacheHit,
      'ai.correctionAttempts': corrections,
    });
  } catch (error) {
    if (error instanceof DocumentRejectedError) return fail(error.code, error.message, false);
    if (error instanceof NotFinancialDocumentError) return fail('NOT_A_FINANCIAL_DOCUMENT', 'This does not look like a bill, receipt or invoice', false);
    if (error instanceof PipelineFailure) return fail(error.code, error.message, error.retryable);
    if (error instanceof ProviderError && !error.retryable) return fail(error.code, error.message, true);

    // Transient (throttling, timeouts, network, database): bounded retries through the queue.
    const code = error instanceof ProviderError ? error.code : 'INTERNAL_ERROR';
    const attempts = Math.max(options.receiveCount ?? 0, document.attempts);
    if (!(error instanceof ProviderError)) console.error(JSON.stringify({ event: 'document_error', documentId, error: (error as Error).name }));
    if (attempts >= config.maxProcessingAttempts) {
      return fail('RETRIES_EXHAUSTED', 'Processing failed after several attempts. Please try again later.', true);
    }
    await setStatus(document._id, EDocumentStatus.QUEUED, {
      lockExpiresAt: null,
      failure: { code, message: 'Temporary failure; will be retried', retryable: true, at: new Date() },
    });
    return { outcome: 'retry', status: EDocumentStatus.QUEUED };
  }
}
