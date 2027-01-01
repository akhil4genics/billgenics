import mongoose, { Document, Model, Schema, Types } from 'mongoose';

/**
 * Per-user merchant registry: what this user has seen from a merchant and how
 * they categorise it. Backs ABN-consistency warnings and category reuse.
 */
export interface IMerchantProfile extends Document {
  userId: Types.ObjectId;
  merchantKey: string;
  displayName: string;
  abns: string[];
  /** Set only by an explicit user correction; takes precedence over every automatic rule. */
  preferredCategory?: string | null;
  documentCount: number;
  lastSeenAt?: Date;
}

const MerchantProfileSchema = new Schema<IMerchantProfile>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    merchantKey: { type: String, required: true },
    displayName: { type: String, required: true, trim: true },
    abns: { type: [String], default: [] },
    preferredCategory: { type: String, default: null },
    documentCount: { type: Number, default: 0 },
    lastSeenAt: Date,
  },
  { timestamps: true }
);

MerchantProfileSchema.index({ userId: 1, merchantKey: 1 }, { unique: true });

const MerchantProfile: Model<IMerchantProfile> =
  mongoose.models.MerchantProfile || mongoose.model<IMerchantProfile>('MerchantProfile', MerchantProfileSchema);

export default MerchantProfile;
