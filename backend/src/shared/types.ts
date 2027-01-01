// Shared types between frontend and backend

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

export enum EEventStatus {
  ACTIVE = 'active',
  SETTLED = 'settled',
  ARCHIVED = 'archived',
}

export enum EMemberStatus {
  INVITED = 'invited',
  ACTIVE = 'active',
}

export enum ESplitType {
  EQUAL = 'equal',
  PERCENTAGE = 'percentage',
  SHARES = 'shares',
  CUSTOM = 'custom',
}

export enum ENotificationType {
  EVENT_INVITE = 'event_invite',
  SETTLEMENT_REQUEST = 'settlement_request',
  SETTLEMENT_CONFIRMED = 'settlement_confirmed',
  EXPENSE_ADDED = 'expense_added',
  RECURRING_BILL_DUE = 'recurring_bill_due',
}

export enum ECadence {
  WEEKLY = 'weekly',
  FORTNIGHTLY = 'fortnightly',
  MONTHLY = 'monthly',
  QUARTERLY = 'quarterly',
  YEARLY = 'yearly',
  CUSTOM = 'custom',
}

export enum ERecurringStatus {
  ACTIVE = 'active',
  PAUSED = 'paused',
  CANCELLED = 'cancelled',
  COMPLETED = 'completed',
}

export enum ERecurringChannel {
  EMAIL = 'email',
  SMS = 'sms',
  APP = 'app',
  DIRECT_DEBIT = 'direct_debit',
  MANUAL = 'manual',
}

export interface IRecurringBill {
  _id: string;
  userId: string;
  name: string;
  category: EBillCategory;
  amount: number;
  cadence: ECadence;
  intervalDays?: number;
  nextDueDate: string;
  endDate?: string;
  lastPaidDate?: string;
  reminderDaysBefore: number;
  channel: ERecurringChannel;
  notes?: string;
  status: ERecurringStatus;
  autoDetected: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface IRecurringForecastItem {
  recurringBillId: string;
  name: string;
  category: EBillCategory;
  amount: number;
  dueDate: string;
  channel: ERecurringChannel;
}

export interface IRecurringSuggestion {
  name: string;
  category: EBillCategory;
  amount: number;
  cadence: ECadence;
  intervalDays?: number;
  nextDueDate: string;
  occurrences: number;
  confidence: 'high' | 'medium' | 'low';
}

export interface IBillItem {
  name: string;
  quantity: number;
  unitPrice: number;
  total: number;
}

export interface IBillAttachment {
  key: string;
  filename: string;
  contentType: string;
  size?: number;
  url?: string;
}

export interface IBillWarranty {
  expiryDate?: string;
  details?: string;
}

export interface IBill {
  _id: string;
  userId: string;
  storeName: string;
  storeABN?: string;
  storeAddress?: string;
  date: string;
  category: EBillCategory;
  items: IBillItem[];
  subtotal: number;
  tax: number;
  total: number;
  paymentMethod?: string;
  notes?: string;
  receiptImageKey?: string;
  receiptImageUrl?: string;
  tags: string[];
  warranty?: IBillWarranty;
  attachments: IBillAttachment[];
  entryMethod: EEntryMethod;
  recurringBillId?: string;
  status: EBillStatus;
  createdAt: string;
  updatedAt: string;
}

export interface IEventMember {
  userId?: string;
  email: string;
  name: string;
  status: EMemberStatus;
}

export interface IEvent {
  _id: string;
  name: string;
  description?: string;
  createdBy: string;
  members: IEventMember[];
  status: EEventStatus;
  createdAt: string;
  updatedAt: string;
}

export interface IExpenseSplit {
  userId: string;
  amount: number;
  settled: boolean;
}

export interface IExpense {
  _id: string;
  eventId: string;
  description: string;
  amount: number;
  paidBy: string;
  splitType: ESplitType;
  splits: IExpenseSplit[];
  category: EBillCategory;
  date: string;
  createdAt: string;
  updatedAt: string;
}

export interface INotification {
  _id: string;
  userId: string;
  type: ENotificationType;
  message: string;
  relatedEventId?: string;
  relatedUserId?: string;
  read: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface IUser {
  id: string;
  email: string;
  name: string;
  firstName: string;
  username: string;
  adminUser?: boolean;
}

export enum EBlogStatus {
  DRAFT = 'draft',
  PUBLISHED = 'published',
}

export interface IBlogSection {
  title: string;
  description: string;
  imageKey?: string;
  imageUrl?: string;
}

export interface IBlog {
  _id: string;
  title: string;
  slug: string;
  excerpt: string;
  coverImageKey?: string;
  coverImageUrl?: string;
  sections: IBlogSection[];
  tags: string[];
  author: {
    userId: string;
    name: string;
  };
  status: EBlogStatus;
  publishedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ApiResponse<T = unknown> {
  success?: boolean;
  error?: string;
  data?: T;
}

export interface IBillStats {
  totalSpent: number;
  billCount: number;
  categoryBreakdown: { category: EBillCategory; total: number; count: number }[];
  topCategory?: EBillCategory;
}

export interface IBalance {
  from: { userId: string; name: string };
  to: { userId: string; name: string };
  amount: number;
}

/* ─── Document processing (receipts / invoices / utility bills) ─────────── */

export enum EDocumentStatus {
  UPLOADED = 'UPLOADED',
  QUEUED = 'QUEUED',
  PREPROCESSING = 'PREPROCESSING',
  EXTRACTING = 'EXTRACTING',
  VALIDATING = 'VALIDATING',
  COMPLETED = 'COMPLETED',
  NEEDS_REVIEW = 'NEEDS_REVIEW',
  DUPLICATE = 'DUPLICATE',
  FAILED = 'FAILED',
}

export enum EExpenseCategory {
  GROCERIES = 'groceries',
  RESTAURANTS = 'restaurants_takeaway',
  FUEL = 'fuel',
  VEHICLE = 'vehicle',
  PUBLIC_TRANSPORT = 'public_transport',
  ELECTRICITY = 'electricity',
  GAS = 'gas',
  WATER = 'water',
  TELECOMMUNICATIONS = 'telecommunications',
  INTERNET = 'internet',
  HEALTHCARE = 'healthcare',
  PHARMACY = 'pharmacy',
  INSURANCE = 'insurance',
  EDUCATION = 'education',
  ENTERTAINMENT = 'entertainment',
  SHOPPING = 'shopping',
  TRAVEL = 'travel',
  HOME_MAINTENANCE = 'home_maintenance',
  BUSINESS = 'business',
  SUBSCRIPTIONS = 'subscriptions',
  GOVERNMENT = 'government_charges',
  OTHER = 'other',
}

export const EXPENSE_CATEGORY_LABELS: Record<EExpenseCategory, string> = {
  [EExpenseCategory.GROCERIES]: 'Groceries',
  [EExpenseCategory.RESTAURANTS]: 'Restaurants & takeaway',
  [EExpenseCategory.FUEL]: 'Fuel',
  [EExpenseCategory.VEHICLE]: 'Vehicle expenses',
  [EExpenseCategory.PUBLIC_TRANSPORT]: 'Public transport',
  [EExpenseCategory.ELECTRICITY]: 'Electricity',
  [EExpenseCategory.GAS]: 'Gas',
  [EExpenseCategory.WATER]: 'Water',
  [EExpenseCategory.TELECOMMUNICATIONS]: 'Telecommunications',
  [EExpenseCategory.INTERNET]: 'Internet',
  [EExpenseCategory.HEALTHCARE]: 'Healthcare',
  [EExpenseCategory.PHARMACY]: 'Pharmacy',
  [EExpenseCategory.INSURANCE]: 'Insurance',
  [EExpenseCategory.EDUCATION]: 'Education',
  [EExpenseCategory.ENTERTAINMENT]: 'Entertainment',
  [EExpenseCategory.SHOPPING]: 'Shopping',
  [EExpenseCategory.TRAVEL]: 'Travel',
  [EExpenseCategory.HOME_MAINTENANCE]: 'Home maintenance',
  [EExpenseCategory.BUSINESS]: 'Business expenses',
  [EExpenseCategory.SUBSCRIPTIONS]: 'Subscriptions',
  [EExpenseCategory.GOVERNMENT]: 'Government charges',
  [EExpenseCategory.OTHER]: 'Other',
};

/** Detailed expense category → the legacy 10-value Bill category used by existing screens. */
export const EXPENSE_TO_BILL_CATEGORY: Record<EExpenseCategory, EBillCategory> = {
  [EExpenseCategory.GROCERIES]: EBillCategory.GROCERY,
  [EExpenseCategory.RESTAURANTS]: EBillCategory.DINING,
  [EExpenseCategory.FUEL]: EBillCategory.TRANSPORT,
  [EExpenseCategory.VEHICLE]: EBillCategory.TRANSPORT,
  [EExpenseCategory.PUBLIC_TRANSPORT]: EBillCategory.TRANSPORT,
  [EExpenseCategory.ELECTRICITY]: EBillCategory.UTILITIES,
  [EExpenseCategory.GAS]: EBillCategory.UTILITIES,
  [EExpenseCategory.WATER]: EBillCategory.UTILITIES,
  [EExpenseCategory.TELECOMMUNICATIONS]: EBillCategory.TELEPHONE,
  [EExpenseCategory.INTERNET]: EBillCategory.TELEPHONE,
  [EExpenseCategory.HEALTHCARE]: EBillCategory.HEALTH,
  [EExpenseCategory.PHARMACY]: EBillCategory.HEALTH,
  [EExpenseCategory.INSURANCE]: EBillCategory.OTHER,
  [EExpenseCategory.EDUCATION]: EBillCategory.OTHER,
  [EExpenseCategory.ENTERTAINMENT]: EBillCategory.ENTERTAINMENT,
  [EExpenseCategory.SHOPPING]: EBillCategory.OTHER,
  [EExpenseCategory.TRAVEL]: EBillCategory.TRANSPORT,
  [EExpenseCategory.HOME_MAINTENANCE]: EBillCategory.OTHER,
  [EExpenseCategory.BUSINESS]: EBillCategory.OTHER,
  [EExpenseCategory.SUBSCRIPTIONS]: EBillCategory.ENTERTAINMENT,
  [EExpenseCategory.GOVERNMENT]: EBillCategory.UTILITIES,
  [EExpenseCategory.OTHER]: EBillCategory.OTHER,
};
