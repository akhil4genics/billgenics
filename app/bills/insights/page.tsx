'use client';

import { useSession } from 'next-auth/react';
import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';
import toast from 'react-hot-toast';
import { Download, Loader2, Search, TrendingDown, TrendingUp } from 'lucide-react';
import { AppHeader } from '@/components/AppHeader';
import { apiDownload, errorMessage, formatCents, formatDate, formatDollars, formatPct } from '@/lib/receipts';
import { useApiData, type ApiQuery } from '@/lib/useApiData';

/* ─── Response shapes (backend/src/controllers/expenses.controller.ts). Bill amounts are dollars. ─── */

interface CategoryRow { category: string; label: string; total: number; gst: number; count: number }
interface MerchantRow { merchantKey: string; name: string; total: number; count: number; lastDate: string }

interface Summary {
  month: number;
  year: number;
  total: number;
  billCount: number;
  gstPaid: number;
  previousMonthTotal: number;
  monthOverMonthPct: number | null;
  byCategory: CategoryRow[];
  topMerchants: MerchantRow[];
  groceries: { averageWeeklySpend: number; averageBasket: number; basis: string };
  documentsNeedingReview: number;
  unusualIncreases: { category: string; label: string; total: number; threeMonthAverage: number; changePct: number | null }[];
  possibleDuplicatePayments: { storeName: string; total: number; dates: string[]; billIds: string[] }[];
}

interface MonthlyRow { year: number; month: number; total: number; gst: number; count: number; changePct: number | null }

interface GstSummary {
  financialYear: number;
  quarters: { quarter: number; label: string; total: number; gst: number; businessTotal: number; businessGst: number; count: number }[];
  totals: { total: number; gst: number; businessTotal: number; businessGst: number };
  disclaimer: string;
}

interface PriceHistory {
  products: {
    name: string;
    merchant: string;
    unit: string;
    packSize: string | null;
    points: { date: string; unitPrice: number }[];
    firstPrice: number;
    latestPrice: number;
    changePct: number | null;
    observations: number;
  }[];
  note: string;
}

interface Utilities {
  electricity: {
    documentId: string;
    billId?: string | null;
    retailer: string | null;
    meter: string | null;
    issueDate: string | null;
    periodStart: string | null;
    periodEnd: string | null;
    totalCents: number | null;
    metrics: { billingDays: number | null; totalKwh: number | null; averageDailyKwh: number | null; averageDailyCostCents: number | null; effectiveCentsPerKwh: number | null; solarExportKwh: number | null };
    comparedWithPrevious: { dailyKwhChangePct: number | null; dailyCostChangePct: number | null; solarExportChangePct: number | null } | null;
  }[];
}

/* ─── Presentation helpers ───────────────────────────────────────────────── */

const selectClass = 'rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const pad = (n: number) => String(n).padStart(2, '0');
const isoDay = (year: number, monthIndex: number, day: number) => {
  const date = new Date(Date.UTC(year, monthIndex, day));
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
};

function Panel<T>({
  title,
  description,
  action,
  query,
  emptyText,
  children,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  query: ApiQuery<T>;
  /** Return text to show instead of the content when there is nothing to chart. */
  emptyText?: (data: T) => string | null;
  children: (data: T) => ReactNode;
}) {
  const empty = query.data !== null && emptyText ? emptyText(query.data) : null;
  return (
    <section className='rounded-xl border border-border bg-card'>
      <div className='flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3'>
        <div>
          <h2 className='flex items-center gap-2 font-semibold text-foreground'>
            {title}
            {query.loading && query.data !== null && <Loader2 className='h-3.5 w-3.5 animate-spin text-muted' aria-hidden />}
          </h2>
          {description && <p className='text-xs text-muted'>{description}</p>}
        </div>
        {action}
      </div>
      <div className='p-4'>
        {query.data !== null && !query.error ? (
          empty ? (
            <p className='py-6 text-center text-sm text-muted'>{empty}</p>
          ) : (
            <div className={query.loading ? 'opacity-60' : undefined}>{children(query.data)}</div>
          )
        ) : query.error ? (
          <div className='py-6 text-center'>
            <p className='text-sm text-foreground'>{query.error}</p>
            <button type='button' onClick={query.reload} className='btn-ghost mt-3'>
              Try again
            </button>
          </div>
        ) : (
          <div className='flex items-center justify-center py-10'>
            <div className='h-7 w-7 animate-spin rounded-full border-4 border-primary border-t-transparent' />
          </div>
        )}
      </div>
    </section>
  );
}

/** A labelled horizontal bar. The figure is always printed, so the bar is never the only way to read it. */
function BarRow({ label, sublabel, value, max, trailing }: { label: string; sublabel?: string; value: number; max: number; trailing?: ReactNode }) {
  const width = max > 0 && value > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0;
  return (
    <li>
      <div className='flex items-baseline justify-between gap-3 text-sm'>
        <span className='min-w-0 truncate text-foreground'>
          {label}
          {sublabel && <span className='ml-2 text-xs text-muted'>{sublabel}</span>}
        </span>
        <span className='flex shrink-0 items-baseline gap-2'>
          {trailing}
          <span className='font-medium tabular-nums text-foreground'>{formatDollars(value)}</span>
        </span>
      </div>
      <div className='mt-1 h-2 overflow-hidden rounded-full bg-secondary' aria-hidden>
        <div className='h-full rounded-full bg-primary' style={{ width: `${width}%` }} />
      </div>
    </li>
  );
}

/** Signed change. Direction is carried by the sign and the icon as well as the colour. */
function Change({ pct, suffix }: { pct: number | null; suffix?: string }) {
  const text = formatPct(pct);
  if (text === null || pct === null) return <span className='text-xs text-muted'>no earlier figure</span>;
  const Icon = pct > 0 ? TrendingUp : pct < 0 ? TrendingDown : null;
  return (
    <span className={`inline-flex items-center gap-1 text-xs font-medium ${pct > 0 ? 'text-red-500' : pct < 0 ? 'text-green-600' : 'text-muted'}`}>
      {Icon && <Icon className='h-3.5 w-3.5' aria-hidden />}
      {text}
      {suffix ? ` ${suffix}` : ''}
    </span>
  );
}

function Stat({ label, value, support }: { label: string; value: ReactNode; support?: ReactNode }) {
  return (
    <div className='rounded-xl border border-border bg-card p-4'>
      <p className='text-xs text-muted'>{label}</p>
      <p className='mt-1 text-2xl font-bold tabular-nums text-foreground'>{value}</p>
      {support && <div className='mt-1 text-xs text-muted'>{support}</div>}
    </div>
  );
}

const RANGES = [
  { value: '1', label: 'Selected month' },
  { value: '3', label: '3 months to selected month' },
  { value: '12', label: '12 months to selected month' },
];

/* ─── Page ───────────────────────────────────────────────────────────────── */

export default function InsightsPage() {
  const { status } = useSession({ required: true });
  const ready = status === 'authenticated';

  const [today] = useState(() => new Date());
  const currentFy = today.getMonth() >= 6 ? today.getFullYear() + 1 : today.getFullYear();

  const [month, setMonth] = useState(today.getMonth() + 1);
  const [year, setYear] = useState(today.getFullYear());
  const [rangeMonths, setRangeMonths] = useState('1');
  const [fy, setFy] = useState(currentFy);
  const [productQuery, setProductQuery] = useState('');
  const [debouncedProduct, setDebouncedProduct] = useState('');
  const [exportFrom, setExportFrom] = useState(`${currentFy - 1}-07-01`);
  const [exportTo, setExportTo] = useState(isoDay(today.getFullYear(), today.getMonth(), today.getDate()));
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedProduct(productQuery.trim()), 400);
    return () => clearTimeout(timer);
  }, [productQuery]);

  // Breakdown range: whole months ending with the selected month (`to` is inclusive on the API).
  const rangeFrom = isoDay(year, month - Number(rangeMonths), 1);
  const rangeTo = isoDay(year, month, 0);
  const rangeQuery = `from=${rangeFrom}&to=${rangeTo}`;

  const summary = useApiData<Summary>(ready ? `/api/expenses/summary?month=${month}&year=${year}` : null);
  const categories = useApiData<{ categories: CategoryRow[] }>(ready ? `/api/expenses/categories?${rangeQuery}` : null);
  const merchants = useApiData<{ merchants: MerchantRow[] }>(ready ? `/api/expenses/merchants?${rangeQuery}&limit=10` : null);
  const monthly = useApiData<{ months: MonthlyRow[] }>(ready ? '/api/expenses/monthly?months=12' : null);
  const gst = useApiData<GstSummary>(ready ? `/api/expenses/gst?fy=${fy}` : null);
  const prices = useApiData<PriceHistory>(ready ? `/api/expenses/prices${debouncedProduct ? `?q=${encodeURIComponent(debouncedProduct)}` : ''}` : null);
  const utilities = useApiData<Utilities>(ready ? '/api/expenses/utilities' : null);

  async function handleExport() {
    if (!exportFrom || !exportTo) {
      toast.error('Choose both dates to export');
      return;
    }
    if (exportTo < exportFrom) {
      toast.error('The end date is before the start date');
      return;
    }
    try {
      setExporting(true);
      const { blob, filename } = await apiDownload(`/api/expenses/export?from=${exportFrom}&to=${exportTo}`);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename ?? `billgenics-expenses-${exportFrom}-to-${exportTo}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      toast.success('Export downloaded');
    } catch (error) {
      toast.error(errorMessage(error, 'Failed to export expenses'));
    } finally {
      setExporting(false);
    }
  }

  const years = Array.from({ length: 5 }, (_, i) => today.getFullYear() - i);
  const fyOptions = Array.from({ length: 5 }, (_, i) => currentFy - i);
  const monthLabel = `${MONTHS[month - 1]} ${year}`;
  const rangeLabel = rangeMonths === '1' ? monthLabel : `${formatDate(rangeFrom)} – ${formatDate(rangeTo)}`;

  return (
    <div className='min-h-screen bg-background'>
      <AppHeader />
      <div className='mx-auto max-w-5xl px-4 py-8 pb-24 md:pb-8'>
        {/* Header */}
        <div className='mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between'>
          <div>
            <h1 className='text-2xl font-bold text-foreground'>Insights</h1>
            <p className='text-sm text-muted'>Spending, GST and price trends worked out from your saved bills.</p>
          </div>
          <div className='flex flex-wrap gap-2'>
            <select value={month} onChange={(e) => setMonth(parseInt(e.target.value, 10))} className={selectClass} aria-label='Month'>
              {MONTHS.map((name, index) => (
                <option key={name} value={index + 1}>{name}</option>
              ))}
            </select>
            <select value={year} onChange={(e) => setYear(parseInt(e.target.value, 10))} className={selectClass} aria-label='Year'>
              {years.map((y) => (
                <option key={y} value={y}>{y}</option>
              ))}
            </select>
          </div>
        </div>

        <div className='space-y-4'>
          {/* Monthly summary */}
          {summary.data && !summary.error ? (
            <>
              <div className={`grid gap-4 sm:grid-cols-2 lg:grid-cols-4 ${summary.loading ? 'opacity-60' : ''}`}>
                <Stat
                  label={`Spent in ${MONTHS[summary.data.month - 1]} ${summary.data.year}`}
                  value={formatDollars(summary.data.total)}
                  support={
                    <>
                      <Change pct={summary.data.monthOverMonthPct} suffix='on the month before' />
                      <span className='mt-0.5 block'>Month before: {formatDollars(summary.data.previousMonthTotal)}</span>
                    </>
                  }
                />
                <Stat label='Bills' value={summary.data.billCount} />
                <Stat label='GST on bills' value={formatDollars(summary.data.gstPaid)} support='As printed on your documents' />
                <Stat
                  label='Groceries per week'
                  value={formatDollars(summary.data.groceries.averageWeeklySpend)}
                  support={`Average shop ${formatDollars(summary.data.groceries.averageBasket)} · ${summary.data.groceries.basis.toLowerCase()}`}
                />
              </div>

              {summary.data.documentsNeedingReview > 0 && (
                <Link href='/bills/receipts' className='block rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 text-sm text-foreground hover:border-amber-500/50'>
                  {summary.data.documentsNeedingReview} uploaded document{summary.data.documentsNeedingReview === 1 ? '' : 's'} still need{summary.data.documentsNeedingReview === 1 ? 's' : ''} your review, so {summary.data.documentsNeedingReview === 1 ? 'it is' : 'they are'} not in these figures yet.
                  <span className='ml-1 font-medium text-primary'>Review documents</span>
                </Link>
              )}

              {(summary.data.unusualIncreases.length > 0 || summary.data.possibleDuplicatePayments.length > 0) && (
                <div className='grid gap-4 md:grid-cols-2'>
                  {summary.data.unusualIncreases.length > 0 && (
                    <section className='rounded-xl border border-border bg-card p-4'>
                      <h2 className='font-semibold text-foreground'>Higher than usual</h2>
                      <p className='text-xs text-muted'>Categories well above their average for the three months before.</p>
                      <ul className='mt-3 space-y-2 text-sm'>
                        {summary.data.unusualIncreases.map((row) => (
                          <li key={row.category} className='flex items-baseline justify-between gap-3'>
                            <span className='min-w-0 truncate text-foreground'>{row.label}</span>
                            <span className='shrink-0 text-right'>
                              <span className='font-medium tabular-nums text-foreground'>{formatDollars(row.total)}</span>
                              <span className='ml-2 text-xs text-muted'>usually {formatDollars(row.threeMonthAverage)}</span>
                            </span>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                  {summary.data.possibleDuplicatePayments.length > 0 && (
                    <section className='rounded-xl border border-border bg-card p-4'>
                      <h2 className='font-semibold text-foreground'>Possible duplicate payments</h2>
                      <p className='text-xs text-muted'>Same merchant and amount within three days. These may be genuine separate purchases.</p>
                      <ul className='mt-3 space-y-2 text-sm'>
                        {summary.data.possibleDuplicatePayments.map((pair, index) => (
                          <li key={index} className='flex flex-wrap items-baseline justify-between gap-x-3'>
                            <span className='min-w-0 truncate text-foreground'>
                              {pair.storeName} <span className='font-medium tabular-nums'>{formatDollars(pair.total)}</span>
                            </span>
                            <span className='text-xs'>
                              {pair.billIds.map((billId, i) => (
                                <Link key={billId} href={`/bills/${billId}`} className='ml-2 text-primary hover:underline'>
                                  {formatDate(pair.dates[i])}
                                </Link>
                              ))}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                </div>
              )}
            </>
          ) : summary.error ? (
            <div className='rounded-xl border border-red-500/30 bg-red-500/5 py-10 text-center'>
              <p className='text-sm text-foreground'>{summary.error}</p>
              <button type='button' onClick={summary.reload} className='btn-ghost mt-3'>
                Try again
              </button>
            </div>
          ) : (
            <div className='flex items-center justify-center py-16'>
              <div className='h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent' />
            </div>
          )}

          {/* Breakdown */}
          <div className='flex flex-wrap items-center justify-between gap-3 pt-2'>
            <p className='text-sm text-muted'>Breakdown for {rangeLabel}</p>
            <select value={rangeMonths} onChange={(e) => setRangeMonths(e.target.value)} className={selectClass} aria-label='Breakdown period'>
              {RANGES.map((range) => (
                <option key={range.value} value={range.value}>{range.label}</option>
              ))}
            </select>
          </div>
          <div className='grid gap-4 md:grid-cols-2'>
            <Panel title='Spend by category' query={categories} emptyText={(data) => (data.categories.length === 0 ? 'No bills in this period' : null)}>
              {(data) => {
                const max = Math.max(...data.categories.map((row) => row.total));
                return (
                  <ul className='space-y-3'>
                    {data.categories.map((row) => (
                      <BarRow key={row.category} label={row.label} sublabel={`${row.count} bill${row.count === 1 ? '' : 's'}`} value={row.total} max={max} />
                    ))}
                  </ul>
                );
              }}
            </Panel>
            <Panel title='Spend by merchant' description='Top 10' query={merchants} emptyText={(data) => (data.merchants.length === 0 ? 'No bills in this period' : null)}>
              {(data) => {
                const max = Math.max(...data.merchants.map((row) => row.total));
                return (
                  <ul className='space-y-3'>
                    {data.merchants.map((row) => (
                      <BarRow key={row.merchantKey} label={row.name} sublabel={`${row.count} bill${row.count === 1 ? '' : 's'} · last ${formatDate(row.lastDate)}`} value={row.total} max={max} />
                    ))}
                  </ul>
                );
              }}
            </Panel>
          </div>

          {/* Monthly trend */}
          <Panel
            title='Monthly trend'
            description='Last 12 months, with the change on the month before'
            query={monthly}
            emptyText={(data) => (data.months.every((row) => row.count === 0) ? 'No bills in the last 12 months' : null)}
          >
            {(data) => {
              const max = Math.max(...data.months.map((row) => row.total));
              return (
                <ul className='space-y-3'>
                  {data.months.map((row) => (
                    <BarRow
                      key={`${row.year}-${row.month}`}
                      label={`${MONTHS[row.month - 1].slice(0, 3)} ${row.year}`}
                      sublabel={`${row.count} bill${row.count === 1 ? '' : 's'}`}
                      value={row.total}
                      max={max}
                      trailing={row.changePct !== null ? <Change pct={row.changePct} /> : undefined}
                    />
                  ))}
                </ul>
              );
            }}
          </Panel>

          {/* GST */}
          <Panel
            title='GST summary'
            description={`Financial year 1 July ${fy - 1} to 30 June ${fy}`}
            query={gst}
            action={
              <select value={fy} onChange={(e) => setFy(parseInt(e.target.value, 10))} className={selectClass} aria-label='Financial year'>
                {fyOptions.map((option) => (
                  <option key={option} value={option}>FY {option - 1}–{String(option).slice(-2)}</option>
                ))}
              </select>
            }
          >
            {(data) => (
              <>
                <div className='overflow-x-auto'>
                  <table className='w-full text-left text-sm'>
                    <thead className='text-xs text-muted'>
                      <tr>
                        <th className='py-1.5 pr-3 font-medium'>Quarter</th>
                        <th className='py-1.5 pr-3 text-right font-medium'>Bills</th>
                        <th className='py-1.5 pr-3 text-right font-medium'>Spend</th>
                        <th className='py-1.5 pr-3 text-right font-medium'>GST</th>
                        <th className='py-1.5 pr-3 text-right font-medium'>Business spend</th>
                        <th className='py-1.5 text-right font-medium'>Business GST</th>
                      </tr>
                    </thead>
                    <tbody className='divide-y divide-border tabular-nums text-foreground'>
                      {data.quarters.map((quarter) => (
                        <tr key={quarter.quarter}>
                          <td className='py-2 pr-3'>{quarter.label}</td>
                          <td className='py-2 pr-3 text-right'>{quarter.count}</td>
                          <td className='py-2 pr-3 text-right'>{formatDollars(quarter.total)}</td>
                          <td className='py-2 pr-3 text-right'>{formatDollars(quarter.gst)}</td>
                          <td className='py-2 pr-3 text-right'>{formatDollars(quarter.businessTotal)}</td>
                          <td className='py-2 text-right'>{formatDollars(quarter.businessGst)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot className='border-t border-border font-semibold tabular-nums text-foreground'>
                      <tr>
                        <td className='py-2 pr-3'>Year</td>
                        <td className='py-2 pr-3 text-right'>{data.quarters.reduce((count, quarter) => count + quarter.count, 0)}</td>
                        <td className='py-2 pr-3 text-right'>{formatDollars(data.totals.total)}</td>
                        <td className='py-2 pr-3 text-right'>{formatDollars(data.totals.gst)}</td>
                        <td className='py-2 pr-3 text-right'>{formatDollars(data.totals.businessTotal)}</td>
                        <td className='py-2 text-right'>{formatDollars(data.totals.businessGst)}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
                <p className='mt-3 text-xs text-muted'>Business figures include only expenses you have confirmed as business expenses.</p>
                <p className='mt-1 text-xs text-muted'>{data.disclaimer}</p>
              </>
            )}
          </Panel>

          {/* Prices */}
          <Panel
            title='Product price changes'
            description='Products you bought more than once in the last 12 months'
            query={prices}
            action={
              <div className='relative'>
                <Search className='absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted' aria-hidden />
                <input
                  type='text'
                  value={productQuery}
                  onChange={(e) => setProductQuery(e.target.value)}
                  placeholder='Search products...'
                  aria-label='Search products'
                  className='w-48 rounded-lg border border-border bg-background py-2 pl-9 pr-3 text-sm text-foreground placeholder:text-muted focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary'
                />
              </div>
            }
            emptyText={(data) =>
              data.products.length === 0 ? (debouncedProduct ? `No repeat purchases matching "${debouncedProduct}"` : 'No product has been bought twice yet, so there is nothing to compare') : null
            }
          >
            {(data) => (
              <>
                <ul className='divide-y divide-border'>
                  {data.products.map((product, index) => (
                    <li key={index} className='flex items-center justify-between gap-3 py-2.5 first:pt-0'>
                      <div className='min-w-0'>
                        <p className='truncate text-sm text-foreground'>{product.name}</p>
                        <p className='text-xs text-muted'>
                          {[product.merchant, product.packSize, `per ${product.unit}`, `${product.observations} purchases`].filter(Boolean).join(' \u00B7 ')}
                        </p>
                        <p className='text-xs text-muted'>
                          {formatDate(product.points[0]?.date)} to {formatDate(product.points[product.points.length - 1]?.date)}
                        </p>
                      </div>
                      <div className='shrink-0 text-right'>
                        <p className='text-sm tabular-nums text-foreground'>
                          <span className='text-muted'>{formatDollars(product.firstPrice)} →</span> <span className='font-medium'>{formatDollars(product.latestPrice)}</span>
                        </p>
                        <Change pct={product.changePct} />
                      </div>
                    </li>
                  ))}
                </ul>
                <p className='mt-3 text-xs text-muted'>{data.note}</p>
              </>
            )}
          </Panel>

          {/* Electricity */}
          <Panel
            title='Electricity bills'
            description='Each bill compared with the one before it for the same meter, per day'
            query={utilities}
            emptyText={(data) => (data.electricity.length === 0 ? 'No processed electricity bills yet. Upload one from Documents to compare usage and cost.' : null)}
          >
            {(data) => (
              <ul className='divide-y divide-border'>
                {data.electricity.map((bill) => (
                  <li key={bill.documentId} className='py-3 first:pt-0 last:pb-0'>
                    <div className='flex flex-wrap items-baseline justify-between gap-x-3'>
                      <Link href={`/bills/receipts/${bill.documentId}`} className='min-w-0 truncate text-sm font-medium text-foreground hover:text-primary'>
                        {bill.retailer ?? 'Electricity bill'}
                        {bill.meter && <span className='ml-2 text-xs font-normal text-muted'>Meter {bill.meter}</span>}
                      </Link>
                      <span className='text-sm font-medium tabular-nums text-foreground'>{formatCents(bill.totalCents)}</span>
                    </div>
                    <p className='mt-0.5 text-xs text-muted'>
                      {bill.periodStart || bill.periodEnd ? `${formatDate(bill.periodStart)} – ${formatDate(bill.periodEnd)}` : `Issued ${formatDate(bill.issueDate)}`}
                      {bill.metrics.billingDays !== null ? ` · ${bill.metrics.billingDays} days` : ''}
                      {bill.metrics.totalKwh !== null ? ` · ${bill.metrics.totalKwh} kWh` : ''}
                    </p>
                    <dl className='mt-2 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4'>
                      <div>
                        <dt className='text-xs text-muted'>Daily usage</dt>
                        <dd className='tabular-nums text-foreground'>{bill.metrics.averageDailyKwh !== null ? `${bill.metrics.averageDailyKwh} kWh` : '—'}</dd>
                        {bill.comparedWithPrevious && <Change pct={bill.comparedWithPrevious.dailyKwhChangePct} />}
                      </div>
                      <div>
                        <dt className='text-xs text-muted'>Daily cost</dt>
                        <dd className='tabular-nums text-foreground'>{formatCents(bill.metrics.averageDailyCostCents)}</dd>
                        {bill.comparedWithPrevious && <Change pct={bill.comparedWithPrevious.dailyCostChangePct} />}
                      </div>
                      <div>
                        <dt className='text-xs text-muted'>Cost per kWh (whole bill)</dt>
                        <dd className='tabular-nums text-foreground'>{bill.metrics.effectiveCentsPerKwh !== null ? `${bill.metrics.effectiveCentsPerKwh} c` : '—'}</dd>
                      </div>
                      {bill.metrics.solarExportKwh !== null && (
                        <div>
                          <dt className='text-xs text-muted'>Solar export</dt>
                          <dd className='tabular-nums text-foreground'>{bill.metrics.solarExportKwh} kWh</dd>
                          {bill.comparedWithPrevious && bill.comparedWithPrevious.solarExportChangePct !== null && (
                            <span className='text-xs text-muted'>{formatPct(bill.comparedWithPrevious.solarExportChangePct)} per day</span>
                          )}
                        </div>
                      )}
                    </dl>
                    {!bill.comparedWithPrevious && <p className='mt-1 text-xs text-muted'>No earlier bill for this meter to compare with.</p>}
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          {/* Export */}
          <section className='rounded-xl border border-border bg-card p-4'>
            <h2 className='font-semibold text-foreground'>Export to CSV</h2>
            <p className='text-xs text-muted'>One row per saved bill, for a spreadsheet or your accountant. Up to three years and 5,000 bills per export.</p>
            <div className='mt-3 flex flex-wrap items-end gap-3'>
              <label className='text-xs text-muted'>
                From
                <input type='date' value={exportFrom} max={exportTo || undefined} onChange={(e) => setExportFrom(e.target.value)} className={`mt-1 block ${selectClass}`} />
              </label>
              <label className='text-xs text-muted'>
                To
                <input type='date' value={exportTo} min={exportFrom || undefined} onChange={(e) => setExportTo(e.target.value)} className={`mt-1 block ${selectClass}`} />
              </label>
              <button type='button' onClick={handleExport} disabled={exporting || !ready} className='btn-primary'>
                {exporting ? <Loader2 className='h-4 w-4 animate-spin' aria-hidden /> : <Download className='h-4 w-4' aria-hidden />}
                {exporting ? 'Exporting…' : 'Export CSV'}
              </button>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
