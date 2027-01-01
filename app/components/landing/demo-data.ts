/* Sample data for the landing-page product previews.
 * Everything is stored in integer cents and every total / share / percentage
 * is derived here, so the figures shown across sections always reconcile.
 * Snapshot: month-to-date as of 12 March 2025. */

export function aud(cents: number): string {
  return `A$${(cents / 100).toLocaleString('en-AU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

/* ─── Scanned receipt ─────────────────────────────────────────────────────── */
const receiptItems = [
  { name: 'Bananas 1kg', cents: 420 },
  { name: 'Milk 2L', cents: 350 },
  { name: 'Bread', cents: 310 },
  { name: 'Eggs 12pk', cents: 750 },
  { name: 'Chicken breast 1kg', cents: 1300 },
  { name: 'Olive oil 750ml', cents: 1500 },
  { name: 'Coffee beans 500g', cents: 1800 },
  { name: 'Greek yoghurt 1kg', cents: 740 },
  { name: 'Laundry liquid 2L', cents: 1250 },
];

export const RECEIPT = {
  store: 'Corner Pantry',
  category: 'Groceries',
  date: '11 Mar 2025',
  time: '10:24',
  items: receiptItems,
  total: sum(receiptItems.map((i) => i.cents)), // A$84.20
};

/* ─── Spending this month ─────────────────────────────────────────────────── */
const EARLIER_GROCERY_SHOP = 9645; // 4 Mar

const categories = [
  { label: 'Rent', cents: 105000, bills: 1, color: '#6366f1' },
  { label: 'Groceries', cents: RECEIPT.total + EARLIER_GROCERY_SHOP, bills: 2, color: '#34d399' },
  { label: 'Utilities', cents: 11875, bills: 1, color: '#fbbf24' },
  { label: 'Subscriptions', cents: 4900, bills: 1, color: '#c084fc' },
];

const monthTotal = sum(categories.map((c) => c.cents));

export const SPENDING = {
  month: 'March',
  asOf: '12 Mar',
  total: monthTotal,
  billCount: sum(categories.map((c) => c.bills)),
  categories: categories.map((c) => ({ ...c, share: c.cents / monthTotal })),
};

/* Previous months are full-month totals; March is month-to-date. */
export const MONTHLY_TREND: { month: string; cents: number; current?: boolean }[] = [
  { month: 'Nov', cents: 161230 },
  { month: 'Dec', cents: 184510 },
  { month: 'Jan', cents: 157085 },
  { month: 'Feb', cents: 158800 },
  { month: 'Mar', cents: monthTotal, current: true },
];

/* ─── Upcoming + recurring ────────────────────────────────────────────────── */
export const UPCOMING: { name: string; due: string; day: number | null; cents: number; kind: 'power' | 'wifi' | 'home' }[] = [
  { name: 'Electricity', due: 'Due 18 Mar', day: 18, cents: 14230, kind: 'power' },
  { name: 'Internet', due: 'Due 20 Mar', day: 20, cents: 8999, kind: 'wifi' },
  { name: 'Rent', due: 'Due 1 Apr', day: null, cents: 105000, kind: 'home' },
];

/* Week of Mon 17 – Sun 23 March 2025 */
export const CALENDAR_WEEK = {
  label: 'Mar 2025',
  weekdays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
  days: [17, 18, 19, 20, 21, 22, 23],
  due: UPCOMING.filter((u) => u.day !== null),
};

export const RECURRING = [
  { name: 'Netflix', cadence: 'Monthly', next: 'Next 28 Mar', cents: 2299 },
  { name: 'Gym membership', cadence: 'Monthly', next: 'Next 1 Apr', cents: 4900 },
];

/* ─── Shared expense ──────────────────────────────────────────────────────── */
const splitMembers = ['JT', 'SK', 'RD'];
const splitTotal = 42000;

export const SPLIT = {
  name: 'Trip to Byron',
  members: splitMembers,
  total: splitTotal,
  share: splitTotal / splitMembers.length, // A$140.00
};
