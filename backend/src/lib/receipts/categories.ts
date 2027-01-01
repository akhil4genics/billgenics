/** Deterministic expense categorisation. The model's suggestion is only one input, and the lowest-priority one with evidence. */
import { EExpenseCategory } from '../../shared/types';
import type { MerchantMatch } from './merchants';
import type { DocumentType } from './schema';

export type CategorySource = 'user_preference' | 'merchant_registry' | 'keyword' | 'model' | 'default';

export interface CategoryDecision {
  category: EExpenseCategory;
  source: CategorySource;
}

const C = EExpenseCategory;

const KEYWORD_RULES: [RegExp, EExpenseCategory][] = [
  [/\b(unleaded|ulp|diesel|e10|premium 9[58]|petrol|lpg autogas)\b/, C.FUEL],
  [/\b(electricity|kwh|nmi)\b/, C.ELECTRICITY],
  [/\b(natural gas|gas usage|mirn|megajoule)\b/, C.GAS],
  [/\b(water usage|sewerage|kilolitre|water service)\b/, C.WATER],
  [/\b(nbn|broadband|internet plan|fibre)\b/, C.INTERNET],
  [/\b(mobile plan|sim only|phone plan|call charges)\b/, C.TELECOMMUNICATIONS],
  [/\b(pharmacy|chemist|prescription|pbs)\b/, C.PHARMACY],
  [/\b(medicare|consultation|gp visit|dental|physio|pathology|radiology|specialist)\b/, C.HEALTHCARE],
  [/\b(insurance|premium due|policy number)\b/, C.INSURANCE],
  [/\b(council rates|rates notice|registration renewal|rego|fine|licence renewal)\b/, C.GOVERNMENT],
  [/\b(opal|myki|go card|metrocard|train fare|bus fare)\b/, C.PUBLIC_TRANSPORT],
  [/\b(service|tyres?|wheel alignment|brake pads?|logbook|mechanic)\b/, C.VEHICLE],
  [/\b(subscription|monthly plan|annual plan|membership renewal)\b/, C.SUBSCRIPTIONS],
  [/\b(tuition|school fees|course fee|textbook)\b/, C.EDUCATION],
  [/\b(flight|airfare|hotel|accommodation|boarding pass)\b/, C.TRAVEL],
  [/\b(restaurant|cafe|takeaway|dine in|table \d+|barista)\b/, C.RESTAURANTS],
];

export function categoriseText(text: string | null | undefined): EExpenseCategory | null {
  if (!text) return null;
  const lower = text.toLowerCase();
  return KEYWORD_RULES.find(([pattern]) => pattern.test(lower))?.[1] ?? null;
}

export interface CategoriseInput {
  userPreference?: EExpenseCategory | null;
  merchant?: MerchantMatch | null;
  modelCategory?: EExpenseCategory | null;
  documentType?: DocumentType;
  /** Merchant name, summary and item descriptions — used for keyword rules. */
  text?: string | null;
}

/**
 * Precedence: what the user chose for this merchant before → known merchant
 * default → the model's reading of the document → keyword rules → other.
 * The model ranks above keywords because a keyword on one line ("service fee")
 * is weaker evidence than the whole document.
 */
export function categoriseDocument(input: CategoriseInput): CategoryDecision {
  if (input.userPreference) return { category: input.userPreference, source: 'user_preference' };
  if (input.merchant?.defaultCategory) {
    // A fuel-brand convenience purchase is still more likely fuel; a supermarket bill is groceries.
    return { category: input.merchant.defaultCategory, source: 'merchant_registry' };
  }
  if (input.modelCategory && input.modelCategory !== C.OTHER && input.modelCategory !== C.BUSINESS) {
    return { category: input.modelCategory, source: 'model' };
  }
  const keyword = categoriseText(input.text);
  if (keyword) return { category: keyword, source: 'keyword' };
  return { category: C.OTHER, source: 'default' };
}

/** Line-item category: keyword evidence on the line, otherwise the document's category. */
export function categoriseItem(description: string | null, documentCategory: EExpenseCategory): EExpenseCategory {
  return categoriseText(description) ?? documentCategory;
}
