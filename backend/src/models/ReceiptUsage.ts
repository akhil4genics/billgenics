import mongoose, { Document, Model, Schema, Types } from 'mongoose';

/** One row per user per calendar month (Australia/Sydney). Doubles as the atomic quota counter. */
export interface IReceiptUsage extends Document {
  userId: Types.ObjectId;
  period: string; // YYYY-MM
  documents: number;
  aiCalls: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}

const ReceiptUsageSchema = new Schema<IReceiptUsage>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    period: { type: String, required: true },
    documents: { type: Number, default: 0 },
    aiCalls: { type: Number, default: 0 },
    inputTokens: { type: Number, default: 0 },
    outputTokens: { type: Number, default: 0 },
    estimatedCostUsd: { type: Number, default: 0 },
  },
  { timestamps: true }
);

ReceiptUsageSchema.index({ userId: 1, period: 1 }, { unique: true });

const ReceiptUsage: Model<IReceiptUsage> =
  mongoose.models.ReceiptUsage || mongoose.model<IReceiptUsage>('ReceiptUsage', ReceiptUsageSchema);

export default ReceiptUsage;
