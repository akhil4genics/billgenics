import mongoose, { Document, Model, Schema, Types } from 'mongoose';
import { EDocumentStatus } from '../shared/types';
import type { Extraction } from '../lib/receipts/schema';
import type { ValidationResult } from '../lib/receipts/validation';
import type { ElectricityMetrics } from '../lib/receipts/utility';

export { EDocumentStatus };

/** Statuses that mean a worker currently owns the document. */
export const IN_PROGRESS_STATUSES = [EDocumentStatus.PREPROCESSING, EDocumentStatus.EXTRACTING, EDocumentStatus.VALIDATING];

export interface IDocumentFailure {
  code: string;
  message: string;
  retryable: boolean;
  at: Date;
}

export interface IDocumentDuplicate {
  kind: 'confirmed' | 'possible';
  reason: string;
  ofDocumentId?: Types.ObjectId;
  ofBillId?: Types.ObjectId;
}

export interface IReceiptDocument extends Document {
  userId: Types.ObjectId;
  status: EDocumentStatus;
  source: {
    key: string;
    originalFilename?: string;
    declaredContentType?: string;
    detectedType?: string;
    sizeBytes?: number;
    sha256?: string;
    pageCount?: number;
    strategy?: string;
  };
  attempts: number;
  lockExpiresAt?: Date | null;
  timeline: { status: EDocumentStatus; at: Date }[];
  failure?: IDocumentFailure | null;
  ai: {
    provider?: string;
    modelId?: string;
    promptVersion?: string;
    schemaVersion?: string;
    cacheKey?: string;
    cacheHit: boolean;
    calls: number;
    correctionAttempts: number;
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd: number;
    durationMs: number;
  };
  processingMs?: number;
  usageCounted: boolean;
  usagePeriod?: string;
  /** Normalised model output. Never edited after extraction. */
  extraction?: Extraction | null;
  /** Effective values: the extraction with any user corrections applied. */
  current?: Extraction | null;
  /** Dotted paths the user changed, e.g. "totals.gstCents", "items". */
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
  dedupe?: { strict?: string | null; loose?: string | null; items?: string | null; time?: string | null; documentNumber?: string | null } | null;
  duplicate?: IDocumentDuplicate | null;
  billId?: Types.ObjectId | null;
  businessExpenseConfirmed: boolean;
  reviewedAt?: Date | null;
  queuedAt?: Date;
  startedAt?: Date;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const ReceiptDocumentSchema = new Schema<IReceiptDocument>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    status: { type: String, enum: Object.values(EDocumentStatus), default: EDocumentStatus.UPLOADED, required: true },
    source: {
      key: { type: String, required: true },
      originalFilename: { type: String, trim: true },
      declaredContentType: { type: String },
      detectedType: { type: String },
      sizeBytes: { type: Number },
      sha256: { type: String },
      pageCount: { type: Number },
      strategy: { type: String },
    },
    attempts: { type: Number, default: 0 },
    lockExpiresAt: { type: Date, default: null },
    timeline: { type: [{ _id: false, status: String, at: Date }], default: [] },
    failure: {
      type: new Schema({ code: String, message: String, retryable: Boolean, at: Date }, { _id: false }),
      default: null,
    },
    ai: {
      provider: String,
      modelId: String,
      promptVersion: String,
      schemaVersion: String,
      cacheKey: String,
      cacheHit: { type: Boolean, default: false },
      calls: { type: Number, default: 0 },
      correctionAttempts: { type: Number, default: 0 },
      inputTokens: { type: Number, default: 0 },
      outputTokens: { type: Number, default: 0 },
      estimatedCostUsd: { type: Number, default: 0 },
      durationMs: { type: Number, default: 0 },
    },
    processingMs: Number,
    usageCounted: { type: Boolean, default: false },
    usagePeriod: String,
    extraction: { type: Schema.Types.Mixed, default: null },
    current: { type: Schema.Types.Mixed, default: null },
    correctedFields: { type: [String], default: [] },
    validation: { type: Schema.Types.Mixed, default: null },
    enrichment: { type: Schema.Types.Mixed, default: null },
    dedupe: {
      type: new Schema({ strict: String, loose: String, items: String, time: String, documentNumber: String }, { _id: false }),
      default: null,
    },
    duplicate: {
      type: new Schema(
        {
          kind: { type: String, enum: ['confirmed', 'possible'] },
          reason: String,
          ofDocumentId: { type: Schema.Types.ObjectId, ref: 'ReceiptDocument' },
          ofBillId: { type: Schema.Types.ObjectId, ref: 'Bill' },
        },
        { _id: false }
      ),
      default: null,
    },
    billId: { type: Schema.Types.ObjectId, ref: 'Bill', default: null },
    businessExpenseConfirmed: { type: Boolean, default: false },
    reviewedAt: { type: Date, default: null },
    queuedAt: Date,
    startedAt: Date,
    completedAt: Date,
  },
  { timestamps: true, minimize: false }
);

ReceiptDocumentSchema.index({ userId: 1, createdAt: -1 });
ReceiptDocumentSchema.index({ userId: 1, status: 1, createdAt: -1 });
ReceiptDocumentSchema.index({ userId: 1, 'source.sha256': 1 });
ReceiptDocumentSchema.index({ userId: 1, 'dedupe.strict': 1 }, { sparse: true });
ReceiptDocumentSchema.index({ userId: 1, 'dedupe.loose': 1 }, { sparse: true });

const ReceiptDocument: Model<IReceiptDocument> =
  mongoose.models.ReceiptDocument || mongoose.model<IReceiptDocument>('ReceiptDocument', ReceiptDocumentSchema);

export default ReceiptDocument;
