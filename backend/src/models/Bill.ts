import mongoose, { Document, Model, Schema } from 'mongoose';

export enum EBillCategory {
  GROCERY = 'grocery',
  ELECTRONICS = 'electronics',
  TELEPHONE = 'telephone',
  DINING = 'dining',
  TRANSPORT = 'transport',
  HEALTH = 'health',
  UTILITIES = 'utilities',
  ENTERTAINMENT = 'entertainment',
  CLOTHING = 'clothing',
  OTHER = 'other',
}

export enum EEntryMethod {
  SCAN = 'scan',
  MANUAL = 'manual',
  RECURRING = 'recurring',
}

export enum EBillStatus {
  ACTIVE = 'active',
  DELETED = 'deleted',
}

export interface IBillItem {
  name: string;
  quantity: number;
  unitPrice: number;
  total: number;
  productCode?: string;
  unit?: string;
  gstTreatment?: string;
  expenseCategory?: string;
}

export interface IBillAttachment {
  key: string;
  filename: string;
  contentType: string;
  size?: number;
}

export interface IBillWarranty {
  expiryDate?: Date;
  details?: string;
}

export interface IBillModel extends Document {
  userId: Schema.Types.ObjectId;
  storeName: string;
  storeABN?: string;
  storeAddress?: string;
  date: Date;
  category: EBillCategory;
  items: IBillItem[];
  subtotal: number;
  tax: number;
  total: number;
  paymentMethod?: string;
  notes?: string;
  receiptImageKey?: string;
  tags: string[];
  warranty?: IBillWarranty;
  attachments: IBillAttachment[];
  entryMethod: EEntryMethod;
  recurringBillId?: Schema.Types.ObjectId;
  /** Source document when the bill was produced by the document-processing pipeline. */
  receiptDocumentId?: Schema.Types.ObjectId;
  /** Detailed expense category (EExpenseCategory); `category` keeps the legacy 10-value grouping. */
  expenseCategory?: string;
  /** Only ever set by the user — never inferred. */
  businessExpense?: boolean;
  status: EBillStatus;
  createdAt: Date;
  updatedAt: Date;
}

const BillItemSchema = new Schema<IBillItem>(
  {
    name: { type: String, required: true },
    quantity: { type: Number, required: true, default: 1 },
    unitPrice: { type: Number, required: true },
    total: { type: Number, required: true },
    productCode: { type: String },
    unit: { type: String },
    gstTreatment: { type: String },
    expenseCategory: { type: String },
  },
  { _id: false }
);

const BillAttachmentSchema = new Schema<IBillAttachment>(
  {
    key: { type: String, required: true },
    filename: { type: String, required: true },
    contentType: { type: String, required: true },
    size: { type: Number },
  },
  { _id: false }
);

const BillWarrantySchema = new Schema<IBillWarranty>(
  {
    expiryDate: { type: Date },
    details: { type: String, trim: true },
  },
  { _id: false }
);

const BillSchema = new Schema<IBillModel>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    storeName: { type: String, required: true, trim: true },
    storeABN: { type: String, trim: true },
    storeAddress: { type: String, trim: true },
    date: { type: Date, required: true },
    category: { type: String, enum: Object.values(EBillCategory), default: EBillCategory.OTHER, required: true },
    items: { type: [BillItemSchema], default: [] },
    subtotal: { type: Number, default: 0 },
    tax: { type: Number, default: 0 },
    total: { type: Number, required: true },
    paymentMethod: { type: String, trim: true },
    notes: { type: String, trim: true },
    receiptImageKey: { type: String },
    tags: { type: [String], default: [] },
    warranty: { type: BillWarrantySchema },
    attachments: { type: [BillAttachmentSchema], default: [] },
    entryMethod: { type: String, enum: Object.values(EEntryMethod), required: true },
    recurringBillId: { type: Schema.Types.ObjectId, ref: 'RecurringBill' },
    receiptDocumentId: { type: Schema.Types.ObjectId, ref: 'ReceiptDocument' },
    expenseCategory: { type: String },
    businessExpense: { type: Boolean },
    status: { type: String, enum: Object.values(EBillStatus), default: EBillStatus.ACTIVE, required: true },
  },
  { timestamps: true }
);

BillSchema.index({ userId: 1, date: -1 });
BillSchema.index({ userId: 1, category: 1 });
BillSchema.index({ userId: 1, tags: 1 });
BillSchema.index({ userId: 1, 'warranty.expiryDate': 1 });
BillSchema.index({ userId: 1, recurringBillId: 1 });
// One bill per processed document: makes bill creation idempotent under SQS/Lambda retries.
BillSchema.index(
  { receiptDocumentId: 1 },
  { unique: true, partialFilterExpression: { receiptDocumentId: { $exists: true } } }
);
BillSchema.index(
  { storeName: 'text', 'items.name': 'text', tags: 'text', notes: 'text', 'warranty.details': 'text' },
  { weights: { storeName: 10, tags: 8, 'items.name': 5, notes: 2, 'warranty.details': 2 } }
);

const Bill: Model<IBillModel> = mongoose.models.Bill || mongoose.model<IBillModel>('Bill', BillSchema);

export default Bill;
