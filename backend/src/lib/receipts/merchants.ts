/**
 * Merchant normalisation. Matching never overwrites the printed merchant name:
 * a match is stored alongside it as an unverified suggestion, used for grouping,
 * default categories and duplicate detection.
 */
import { EExpenseCategory } from '../../shared/types';

interface MerchantDefinition {
  key: string;
  name: string;
  category: EExpenseCategory;
  /** Matched against the lowercased, punctuation-stripped printed name. */
  pattern: RegExp;
}

const C = EExpenseCategory;

// Order matters where names overlap (e.g. "woolworths petrol" before "woolworths").
const REGISTRY: MerchantDefinition[] = [
  { key: 'ampol', name: 'Ampol', category: C.FUEL, pattern: /\b(ampol|caltex)\b|woolworths (petrol|caltex)/ },
  { key: 'bp', name: 'BP', category: C.FUEL, pattern: /^bp\b|\bbp (connect|express|australia|truckstop)\b/ },
  { key: 'shell', name: 'Shell', category: C.FUEL, pattern: /\b(shell|coles express|viva energy|reddy express)\b/ },
  { key: '7-eleven', name: '7-Eleven', category: C.FUEL, pattern: /\b(7 ?eleven|seven eleven)\b/ },
  { key: 'woolworths', name: 'Woolworths', category: C.GROCERIES, pattern: /\b(woolworths|woolies)\b/ },
  { key: 'coles', name: 'Coles', category: C.GROCERIES, pattern: /\bcoles\b/ },
  { key: 'aldi', name: 'ALDI', category: C.GROCERIES, pattern: /\baldi\b/ },
  { key: 'costco', name: 'Costco', category: C.GROCERIES, pattern: /\bcostco\b/ },
  { key: 'bunnings', name: 'Bunnings', category: C.HOME_MAINTENANCE, pattern: /\bbunnings\b/ },
  { key: 'kmart', name: 'Kmart', category: C.SHOPPING, pattern: /\bk ?mart\b/ },
  { key: 'target', name: 'Target', category: C.SHOPPING, pattern: /\btarget\b/ },
  { key: 'big-w', name: 'BIG W', category: C.SHOPPING, pattern: /\bbig ?w\b/ },
  { key: 'officeworks', name: 'Officeworks', category: C.SHOPPING, pattern: /\bofficeworks\b/ },
  { key: 'chemist-warehouse', name: 'Chemist Warehouse', category: C.PHARMACY, pattern: /\bchemist warehouse\b/ },
  { key: 'jb-hi-fi', name: 'JB Hi-Fi', category: C.SHOPPING, pattern: /\bjb ?hi ?fi\b/ },
  { key: 'harvey-norman', name: 'Harvey Norman', category: C.SHOPPING, pattern: /\bharvey norman\b/ },
  { key: 'telstra', name: 'Telstra', category: C.TELECOMMUNICATIONS, pattern: /\btelstra\b/ },
  { key: 'optus', name: 'Optus', category: C.TELECOMMUNICATIONS, pattern: /\boptus\b/ },
  { key: 'vodafone', name: 'Vodafone', category: C.TELECOMMUNICATIONS, pattern: /\b(vodafone|tpg telecom)\b/ },
  { key: 'origin-energy', name: 'Origin Energy', category: C.ELECTRICITY, pattern: /\borigin( energy)?\b/ },
  { key: 'agl', name: 'AGL', category: C.ELECTRICITY, pattern: /\bagl\b/ },
  { key: 'amber-electric', name: 'Amber Electric', category: C.ELECTRICITY, pattern: /\bamber electric\b/ },
  { key: 'energyaustralia', name: 'EnergyAustralia', category: C.ELECTRICITY, pattern: /\benergy ?australia\b/ },
  { key: 'sydney-water', name: 'Sydney Water', category: C.WATER, pattern: /\bsydney water\b/ },
];

const COUNCIL_PATTERN = /\b(city|shire|regional|municipal|borough) council\b|\bcouncil\b|\bcity of [a-z]/;
const LEGAL_SUFFIXES = /\b(pty|ltd|limited|proprietary|inc|co|group|holdings|australia|aust|trading as|t a)\b/g;

export interface MerchantMatch {
  /** Stable grouping key. Registry key when recognised, otherwise derived from the name. */
  key: string;
  /** Canonical brand name when recognised. Never replaces the printed name. */
  canonicalName: string | null;
  source: 'registry' | 'council' | 'derived';
  defaultCategory: EExpenseCategory | null;
  /** Always false: matching is a heuristic, not verification against a business register. */
  verified: false;
}

export function cleanMerchantName(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['\u2019]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function slugify(name: string): string {
  return cleanMerchantName(name).replace(/\s+/g, '-');
}

export function matchMerchant(printedName: string | null | undefined, legalName?: string | null): MerchantMatch | null {
  const candidates = [printedName, legalName].filter((n): n is string => !!n && !!n.trim());
  if (candidates.length === 0) return null;

  for (const candidate of candidates) {
    const cleaned = cleanMerchantName(candidate);
    const known = REGISTRY.find((merchant) => merchant.pattern.test(cleaned));
    if (known) {
      return { key: known.key, canonicalName: known.name, source: 'registry', defaultCategory: known.category, verified: false };
    }
  }

  const cleaned = cleanMerchantName(candidates[0]);
  if (COUNCIL_PATTERN.test(cleaned)) {
    return { key: slugify(cleaned), canonicalName: null, source: 'council', defaultCategory: C.GOVERNMENT, verified: false };
  }

  // Unknown merchant: strip legal boilerplate and store numbers so "Joe's Cafe Pty Ltd #12" groups with "Joes Cafe".
  const derived = cleaned
    .replace(LEGAL_SUFFIXES, ' ')
    .replace(/\b(store|shop|branch)? ?#?\d{2,}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { key: slugify(derived || cleaned), canonicalName: null, source: 'derived', defaultCategory: null, verified: false };
}

export const KNOWN_MERCHANTS = REGISTRY.map(({ key, name, category }) => ({ key, name, category }));
