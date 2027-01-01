/**
 * Expense analytics. Everything here is a database query plus arithmetic —
 * no AI calls. Figures come from saved Bills, so manual, scanned, recurring and
 * pipeline-processed expenses are all included.
 */
import { Response } from 'express';
import mongoose from 'mongoose';
import { AuthRequest } from '../middleware/auth';
import Bill, { EBillStatus, EEntryMethod } from '../models/Bill';
import ReceiptDocument, { EDocumentStatus } from '../models/ReceiptDocument';
import { EExpenseCategory, EXPENSE_CATEGORY_LABELS } from '../shared/types';
import { matchMerchant } from '../lib/receipts/merchants';
import { parsePackSize, productKey } from '../lib/receipts/products';
import { compareElectricity, type ElectricityMetrics } from '../lib/receipts/utility';

const DAY = 86_400_000;
const round2 = (value: number) => Math.round(value * 100) / 100;
const pctChange = (current: number, previous: number) => (previous > 0 ? Math.round(((current - previous) / previous) * 1000) / 10 : null);

// Older bills only carry the legacy 10-value category. Map the unambiguous ones; the rest keep their own bucket.
const LEGACY_CATEGORY: Record<string, string> = {
  grocery: EExpenseCategory.GROCERIES,
  dining: EExpenseCategory.RESTAURANTS,
  health: EExpenseCategory.HEALTHCARE,
  telephone: EExpenseCategory.TELECOMMUNICATIONS,
  clothing: EExpenseCategory.SHOPPING,
  electronics: EExpenseCategory.SHOPPING,
};
const LEGACY_LABELS: Record<string, string> = { transport: 'Transport', utilities: 'Utilities' };

function categoryLabel(key: string): string {
  return EXPENSE_CATEGORY_LABELS[key as EExpenseCategory] ?? LEGACY_LABELS[key] ?? key;
}

const CATEGORY_EXPR = { $ifNull: ['$expenseCategory', '$category'] };

function baseMatch(userId: string, from: Date, to: Date) {
  return { userId: new mongoose.Types.ObjectId(userId), status: EBillStatus.ACTIVE, date: { $gte: from, $lt: to } };
}

/** `from`/`to` as YYYY-MM-DD (to is inclusive). Defaults to the current month; capped at three years. */
function parseRange(query: Record<string, unknown>): { from: Date; to: Date } {
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  const now = new Date();
  let from = new Date(now.getFullYear(), now.getMonth(), 1);
  let to = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  if (typeof query.from === 'string' && iso.test(query.from)) from = new Date(`${query.from}T00:00:00.000Z`);
  if (typeof query.to === 'string' && iso.test(query.to)) to = new Date(Date.parse(`${query.to}T00:00:00.000Z`) + DAY);
  if (to <= from) to = new Date(from.getTime() + DAY);
  if (to.getTime() - from.getTime() > 1096 * DAY) from = new Date(to.getTime() - 1096 * DAY);
  return { from, to };
}

function fail(res: Response, error: unknown, context: string): void {
  // Name only: driver and validation messages can quote field values from a document.
  console.error(`${context}:`, (error as Error).name);
  res.status(500).json({ error: 'Failed to load expense data', code: 'INTERNAL_ERROR' });
}

async function categoryTotals(userId: string, from: Date, to: Date) {
  const rows = await Bill.aggregate<{ _id: string; total: number; gst: number; count: number }>([
    { $match: baseMatch(userId, from, to) },
    { $group: { _id: CATEGORY_EXPR, total: { $sum: '$total' }, gst: { $sum: '$tax' }, count: { $sum: 1 } } },
  ]);
  const merged = new Map<string, { category: string; label: string; total: number; gst: number; count: number }>();
  for (const row of rows) {
    const key = LEGACY_CATEGORY[row._id] ?? row._id ?? EExpenseCategory.OTHER;
    const entry = merged.get(key) ?? { category: key, label: categoryLabel(key), total: 0, gst: 0, count: 0 };
    entry.total = round2(entry.total + row.total);
    entry.gst = round2(entry.gst + row.gst);
    entry.count += row.count;
    merged.set(key, entry);
  }
  return [...merged.values()].sort((a, b) => b.total - a.total);
}

async function merchantTotals(userId: string, from: Date, to: Date, limit: number) {
  const rows = await Bill.aggregate<{ _id: string; name: string; total: number; count: number; lastDate: Date }>([
    { $match: baseMatch(userId, from, to) },
    { $sort: { date: -1 } },
    { $group: { _id: { $toLower: { $trim: { input: '$storeName' } } }, name: { $first: '$storeName' }, total: { $sum: '$total' }, count: { $sum: 1 }, lastDate: { $first: '$date' } } },
  ]);
  // Fold store-level spellings ("WOOLWORTHS 1234 TOWN HALL", "Woolworths Metro") into one merchant.
  const merged = new Map<string, { merchantKey: string; name: string; total: number; count: number; lastDate: Date }>();
  for (const row of rows) {
    const match = matchMerchant(row.name);
    const key = match?.key ?? row._id;
    const entry = merged.get(key) ?? { merchantKey: key, name: match?.canonicalName ?? row.name, total: 0, count: 0, lastDate: row.lastDate };
    entry.total = round2(entry.total + row.total);
    entry.count += row.count;
    if (row.lastDate > entry.lastDate) entry.lastDate = row.lastDate;
    merged.set(key, entry);
  }
  return [...merged.values()].sort((a, b) => b.total - a.total).slice(0, limit);
}

/** GET /api/expenses/summary?month&year — headline figures for one month plus deterministic insights. */
export async function getSummary(req: AuthRequest, res: Response): Promise<void> {
  try {
    const userId = req.user!.id;
    const now = new Date();
    const month = Math.min(12, Math.max(1, parseInt(req.query.month as string, 10) || now.getMonth() + 1));
    const year = parseInt(req.query.year as string, 10) || now.getFullYear();
    const from = new Date(year, month - 1, 1);
    const to = new Date(year, month, 1);
    const previousFrom = new Date(year, month - 2, 1);
    const historyFrom = new Date(year, month - 4, 1);

    const [categories, previousCategories, historyCategories, merchants, groceryWeeks, needsReview, monthBills] = await Promise.all([
      categoryTotals(userId, from, to),
      categoryTotals(userId, previousFrom, from),
      categoryTotals(userId, historyFrom, from),
      merchantTotals(userId, from, to, 5),
      Bill.aggregate<{ total: number; count: number }>([
        { $match: { ...baseMatch(userId, new Date(to.getTime() - 84 * DAY), to), $or: [{ expenseCategory: EExpenseCategory.GROCERIES }, { expenseCategory: { $exists: false }, category: 'grocery' }] } },
        { $group: { _id: null, total: { $sum: '$total' }, count: { $sum: 1 } } },
      ]),
      ReceiptDocument.countDocuments({ userId, status: EDocumentStatus.NEEDS_REVIEW }),
      Bill.find(baseMatch(userId, new Date(from.getTime() - 3 * DAY), to)).select('storeName total date entryMethod').sort({ date: 1 }).limit(1000).lean(),
    ]);

    const sum = (rows: { total: number }[]) => round2(rows.reduce((total, row) => total + row.total, 0));
    const total = sum(categories);
    const previousTotal = sum(previousCategories);

    // A category is "unusual" when it runs well above its own three-month average, by a meaningful dollar amount.
    const unusualIncreases = categories
      .map((row) => {
        const average = (historyCategories.find((h) => h.category === row.category)?.total ?? 0) / 3;
        return { category: row.category, label: row.label, total: row.total, threeMonthAverage: round2(average), changePct: pctChange(row.total, average) };
      })
      .filter((row) => row.threeMonthAverage > 0 && row.total > row.threeMonthAverage * 1.5 && row.total - row.threeMonthAverage >= 50);

    // Same merchant and amount within three days, excluding schedules that are expected to repeat.
    const possibleDuplicatePayments: { storeName: string; total: number; dates: Date[]; billIds: unknown[] }[] = [];
    const candidates = monthBills.filter((bill) => bill.entryMethod !== EEntryMethod.RECURRING && bill.total > 0);
    for (let i = 0; i < candidates.length; i++) {
      for (let j = i + 1; j < candidates.length; j++) {
        const a = candidates[i];
        const b = candidates[j];
        if (b.date.getTime() - a.date.getTime() > 3 * DAY) break;
        if (a.total === b.total && a.storeName.trim().toLowerCase() === b.storeName.trim().toLowerCase()) {
          possibleDuplicatePayments.push({ storeName: a.storeName, total: a.total, dates: [a.date, b.date], billIds: [a._id, b._id] });
        }
      }
    }

    const grocery = groceryWeeks[0];
    res.json({
      success: true,
      data: {
        month,
        year,
        total,
        billCount: categories.reduce((count, row) => count + row.count, 0),
        gstPaid: round2(categories.reduce((gst, row) => gst + row.gst, 0)),
        previousMonthTotal: previousTotal,
        monthOverMonthPct: pctChange(total, previousTotal),
        byCategory: categories,
        topMerchants: merchants,
        groceries: {
          averageWeeklySpend: grocery ? round2(grocery.total / 12) : 0,
          averageBasket: grocery?.count ? round2(grocery.total / grocery.count) : 0,
          basis: 'Last 12 weeks',
        },
        documentsNeedingReview: needsReview,
        unusualIncreases,
        possibleDuplicatePayments: possibleDuplicatePayments.slice(0, 20),
      },
    });
  } catch (error) {
    fail(res, error, 'Error building expense summary');
  }
}

/** GET /api/expenses/categories?from&to */
export async function getCategories(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { from, to } = parseRange(req.query);
    res.json({ success: true, data: { from, to, categories: await categoryTotals(req.user!.id, from, to) } });
  } catch (error) {
    fail(res, error, 'Error loading category totals');
  }
}

/** GET /api/expenses/merchants?from&to&limit */
export async function getMerchants(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { from, to } = parseRange(req.query);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 20));
    res.json({ success: true, data: { from, to, merchants: await merchantTotals(req.user!.id, from, to, limit) } });
  } catch (error) {
    fail(res, error, 'Error loading merchant totals');
  }
}

async function monthlySeries(userId: string, from: Date, to: Date) {
  return Bill.aggregate<{ _id: { year: number; month: number }; total: number; gst: number; count: number; businessTotal: number; businessGst: number }>([
    { $match: baseMatch(userId, from, to) },
    {
      $group: {
        _id: { year: { $year: '$date' }, month: { $month: '$date' } },
        total: { $sum: '$total' },
        gst: { $sum: '$tax' },
        count: { $sum: 1 },
        businessTotal: { $sum: { $cond: [{ $eq: ['$businessExpense', true] }, '$total', 0] } },
        businessGst: { $sum: { $cond: [{ $eq: ['$businessExpense', true] }, '$tax', 0] } },
      },
    },
    { $sort: { '_id.year': 1, '_id.month': 1 } },
  ]);
}

/** GET /api/expenses/monthly?months=12 — month-by-month totals with month-over-month change. */
export async function getMonthly(req: AuthRequest, res: Response): Promise<void> {
  try {
    const months = Math.min(36, Math.max(1, parseInt(req.query.months as string, 10) || 12));
    const now = new Date();
    const from = new Date(Date.UTC(now.getFullYear(), now.getMonth() - months + 1, 1));
    const to = new Date(Date.UTC(now.getFullYear(), now.getMonth() + 1, 1));
    const rows = await monthlySeries(req.user!.id, from, to);

    const series = [];
    let previous: number | null = null;
    for (let i = 0; i < months; i++) {
      const cursor = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + i, 1));
      const row = rows.find((r) => r._id.year === cursor.getUTCFullYear() && r._id.month === cursor.getUTCMonth() + 1);
      const total = round2(row?.total ?? 0);
      series.push({
        year: cursor.getUTCFullYear(),
        month: cursor.getUTCMonth() + 1,
        total,
        gst: round2(row?.gst ?? 0),
        count: row?.count ?? 0,
        changePct: previous !== null ? pctChange(total, previous) : null,
      });
      previous = total;
    }
    res.json({ success: true, data: { months: series } });
  } catch (error) {
    fail(res, error, 'Error loading monthly totals');
  }
}

/**
 * GET /api/expenses/gst?fy=2027 — GST shown on saved bills for an Australian
 * financial year (1 July – 30 June), by quarter. Business figures include only
 * expenses the user has explicitly confirmed as business.
 */
export async function getGstSummary(req: AuthRequest, res: Response): Promise<void> {
  try {
    const now = new Date();
    const defaultFy = now.getMonth() >= 6 ? now.getFullYear() + 1 : now.getFullYear();
    const fy = Math.min(2100, Math.max(2000, parseInt(req.query.fy as string, 10) || defaultFy));
    const from = new Date(Date.UTC(fy - 1, 6, 1));
    const to = new Date(Date.UTC(fy, 6, 1));
    const rows = await monthlySeries(req.user!.id, from, to);

    const quarters = [1, 2, 3, 4].map((quarter) => ({ quarter, label: ['Jul–Sep', 'Oct–Dec', 'Jan–Mar', 'Apr–Jun'][quarter - 1], total: 0, gst: 0, businessTotal: 0, businessGst: 0, count: 0 }));
    for (const row of rows) {
      const index = Math.floor(((row._id.month + 5) % 12) / 3); // July → 0
      const quarter = quarters[index];
      quarter.total = round2(quarter.total + row.total);
      quarter.gst = round2(quarter.gst + row.gst);
      quarter.businessTotal = round2(quarter.businessTotal + row.businessTotal);
      quarter.businessGst = round2(quarter.businessGst + row.businessGst);
      quarter.count += row.count;
    }
    const totalOf = (field: 'total' | 'gst' | 'businessTotal' | 'businessGst') => round2(quarters.reduce((sum, q) => sum + q[field], 0));
    res.json({
      success: true,
      data: {
        financialYear: fy,
        from,
        to,
        quarters,
        totals: { total: totalOf('total'), gst: totalOf('gst'), businessTotal: totalOf('businessTotal'), businessGst: totalOf('businessGst') },
        disclaimer: 'GST as printed on your documents. Whether you can claim it depends on your circumstances — this is not tax advice.',
      },
    });
  } catch (error) {
    fail(res, error, 'Error building GST summary');
  }
}

/** GET /api/expenses/utilities — electricity bills in date order, each compared with the previous bill for the same NMI. */
export async function getUtilities(req: AuthRequest, res: Response): Promise<void> {
  try {
    const documents = await ReceiptDocument.find({ userId: req.user!.id, status: EDocumentStatus.COMPLETED, 'enrichment.electricity': { $ne: null } })
      .select('current.merchant.name current.invoice current.totals.totalIncludingGstCents current.electricity.nmi enrichment.electricity billId')
      .sort({ 'current.invoice.issueDate': 1 })
      .limit(60)
      .lean();

    const lastByMeter = new Map<string, ElectricityMetrics>();
    const bills = documents.map((document) => {
      const metrics = document.enrichment!.electricity as ElectricityMetrics;
      const nmi = document.current?.electricity?.nmi ?? null;
      // Bills are only compared within the same meter; without an NMI, within the same retailer.
      const meter = nmi ?? `retailer:${document.current?.merchant.name ?? ''}`;
      const previous = lastByMeter.get(meter);
      lastByMeter.set(meter, metrics);
      return {
        documentId: document._id,
        billId: document.billId,
        retailer: document.current?.merchant.name ?? null,
        // The full NMI identifies a premises: only the last four characters leave the API here.
        meter: nmi ? `••••${nmi.slice(-4)}` : null,
        issueDate: document.current?.invoice.issueDate ?? null,
        periodStart: document.current?.invoice.billingPeriodStart ?? null,
        periodEnd: document.current?.invoice.billingPeriodEnd ?? null,
        totalCents: document.current?.totals.totalIncludingGstCents ?? null,
        metrics,
        comparedWithPrevious: previous ? compareElectricity(metrics, previous) : null,
      };
    });
    res.json({ success: true, data: { electricity: bills.reverse() } });
  } catch (error) {
    fail(res, error, 'Error loading utility comparison');
  }
}

/** GET /api/expenses/prices?q= — unit-price history for products bought more than once in the last 12 months. */
export async function getPriceHistory(req: AuthRequest, res: Response): Promise<void> {
  try {
    const to = new Date();
    const from = new Date(to.getTime() - 365 * DAY);
    const query = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase().slice(0, 80) : '';
    const bills = await Bill.find({ ...baseMatch(req.user!.id, from, new Date(to.getTime() + DAY)), 'items.0': { $exists: true } })
      .select('storeName date items')
      .sort({ date: 1 })
      .limit(2000)
      .lean();

    interface Series { name: string; merchant: string; unit: string; packSize: string | null; points: { date: Date; unitPrice: number }[] }
    const products = new Map<string, Series>();
    for (const bill of bills) {
      const merchant = matchMerchant(bill.storeName);
      const merchantKey = merchant?.key ?? bill.storeName.trim().toLowerCase();
      for (const item of bill.items) {
        if (!item.name || !(item.unitPrice > 0) || item.total < 0) continue;
        if (query && !item.name.toLowerCase().includes(query)) continue;
        const key = productKey(merchantKey, item);
        const size = parsePackSize(item.name);
        const series = products.get(key) ?? {
          name: item.name,
          merchant: merchant?.canonicalName ?? bill.storeName,
          unit: item.unit ?? 'each',
          packSize: size ? `${size.amount}${size.unit}` : null,
          points: [],
        };
        const last = series.points[series.points.length - 1];
        // One observation per purchase day.
        if (!last || last.date.getTime() !== bill.date.getTime()) series.points.push({ date: bill.date, unitPrice: item.unitPrice });
        products.set(key, series);
      }
    }

    const changes = [...products.values()]
      .filter((series) => series.points.length >= 2)
      .map((series) => {
        const first = series.points[0];
        const latest = series.points[series.points.length - 1];
        return { ...series, firstPrice: first.unitPrice, latestPrice: latest.unitPrice, changePct: pctChange(latest.unitPrice, first.unitPrice), observations: series.points.length };
      })
      .sort((a, b) => Math.abs(b.changePct ?? 0) - Math.abs(a.changePct ?? 0))
      .slice(0, 50);

    res.json({ success: true, data: { from, to, products: changes, note: 'Only identical products (same merchant, product, pack size and unit) are compared.' } });
  } catch (error) {
    fail(res, error, 'Error loading price history');
  }
}

/** Quote a CSV cell and neutralise spreadsheet formulas in free-text fields. */
export function csvCell(value: unknown, freeText = false): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (freeText && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** GET /api/expenses/export?from&to — CSV of saved bills. */
export async function exportCsv(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { from, to } = parseRange(req.query);
    const bills = await Bill.find(baseMatch(req.user!.id, from, to))
      .select('date storeName storeABN category expenseCategory subtotal tax total paymentMethod businessExpense entryMethod items')
      .sort({ date: 1 })
      .limit(5000)
      .lean();

    const header = ['Date', 'Merchant', 'ABN', 'Category', 'Subtotal', 'GST', 'Total', 'Payment method', 'Business expense (confirmed)', 'Entry method', 'Line items'];
    const lines = bills.map((bill) =>
      [
        csvCell(bill.date.toISOString().slice(0, 10)),
        csvCell(bill.storeName, true),
        csvCell(bill.storeABN, true),
        csvCell(categoryLabel(LEGACY_CATEGORY[bill.expenseCategory ?? bill.category] ?? bill.expenseCategory ?? bill.category), true),
        csvCell(bill.subtotal.toFixed(2)),
        csvCell(bill.tax.toFixed(2)),
        csvCell(bill.total.toFixed(2)),
        csvCell(bill.paymentMethod, true),
        csvCell(bill.businessExpense ? 'Yes' : 'No'),
        csvCell(bill.entryMethod),
        csvCell(bill.items.length),
      ].join(',')
    );

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="billgenics-expenses-${from.toISOString().slice(0, 10)}.csv"`);
    res.send([header.join(','), ...lines].join('\r\n'));
  } catch (error) {
    fail(res, error, 'Error exporting expenses');
  }
}
