import {
  Bell,
  CalendarClock,
  CheckCircle2,
  Home,
  LayoutDashboard,
  ReceiptText,
  Users,
  Wallet,
  Wifi,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { aud, MONTHLY_TREND, RECEIPT, SPENDING, UPCOMING } from './demo-data';

const SIDEBAR: { label: string; icon: LucideIcon; active?: boolean }[] = [
  { label: 'Dashboard', icon: LayoutDashboard, active: true },
  { label: 'Bills', icon: ReceiptText },
  { label: 'Recurring', icon: CalendarClock },
  { label: 'Events', icon: Users },
];

const UPCOMING_STYLE: Record<(typeof UPCOMING)[number]['kind'], { icon: LucideIcon; tint: string }> = {
  power: { icon: Zap, tint: 'bg-warning/15 text-warning' },
  wifi: { icon: Wifi, tint: 'bg-primary/10 text-primary' },
  home: { icon: Home, tint: 'bg-danger/10 text-danger' },
};

const trendMax = Math.max(...MONTHLY_TREND.map((m) => m.cents));

/* Hero product preview — a miniature of the real dashboard, built from
 * components (not an image) so it stays crisp, themed and lightweight. */
export function HeroDashboard() {
  return (
    <div
      role="img"
      aria-label={`BillGenics dashboard preview with sample data: ${aud(SPENDING.total)} spent so far in ${SPENDING.month}, a monthly spending chart, three upcoming bills and a freshly scanned ${RECEIPT.store} receipt for ${aud(RECEIPT.total)}.`}
      className="relative select-none"
    >
      <div className="flex overflow-hidden rounded-3xl border border-border bg-card shadow-[0_40px_80px_-30px_rgba(59,78,248,0.35)]">
        {/* Sidebar */}
        <div className="hidden w-36 shrink-0 flex-col gap-1 border-r border-border bg-secondary/60 p-3 sm:flex">
          <span className="mb-3 px-2 font-display text-sm font-extrabold text-primary">BillGenics</span>
          {SIDEBAR.map(({ label, icon: Icon, active }) => (
            <span
              key={label}
              className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-[11px] font-medium ${
                active ? 'bg-primary/10 text-primary' : 'text-muted'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </span>
          ))}
        </div>

        {/* Main */}
        <div className="min-w-0 flex-1 p-4 sm:p-5">
          <div className="flex items-start justify-between">
            <div>
              <p className="font-display text-sm font-bold text-foreground">Good morning 👋</p>
              <p className="text-[11px] text-muted">Here&apos;s your bill overview for {SPENDING.month}</p>
            </div>
            <div className="flex items-center gap-2">
              <Bell className="h-4 w-4 text-muted" />
              <span className="flex h-6 w-6 items-center justify-center rounded-full bg-accent text-[9px] font-bold text-white">
                JT
              </span>
            </div>
          </div>

          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            {/* Month total */}
            <div className="rounded-2xl bg-success/10 p-4">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-foreground/70">This month so far</span>
                <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-success/20 text-success">
                  <Wallet className="h-3.5 w-3.5" />
                </span>
              </div>
              <p className="mt-2 font-display text-2xl font-extrabold tracking-tight text-foreground">
                {aud(SPENDING.total)}
              </p>
              <p className="mt-1 text-[10px] font-medium text-foreground/60">
                {SPENDING.billCount} bills · as of {SPENDING.asOf}
              </p>
            </div>

            {/* Monthly spending bars */}
            <div className="rounded-2xl border border-border p-4">
              <span className="text-[11px] font-semibold text-foreground">Monthly spending</span>
              <div className="mt-3 flex h-24 items-end justify-between gap-2">
                {MONTHLY_TREND.map((m) => (
                  <div key={m.month} className="flex h-full flex-1 flex-col items-center justify-end gap-1">
                    <span
                      className={`w-full max-w-6 rounded-t-md ${m.current ? 'bg-primary' : 'bg-primary/25'}`}
                      style={{ height: `${(m.cents / trendMax) * 100}%` }}
                    />
                    <span className={`text-[9px] ${m.current ? 'font-bold text-foreground' : 'text-muted'}`}>
                      {m.month}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            {/* Upcoming bills (half width on desktop leaves room for the floating receipt card) */}
            <div className="rounded-2xl border border-border p-4 sm:col-span-2 lg:col-span-1">
              <span className="text-[11px] font-semibold text-foreground">Upcoming bills</span>
              <ul className="mt-2 divide-y divide-border">
                {UPCOMING.map((bill) => {
                  const { icon: Icon, tint } = UPCOMING_STYLE[bill.kind];
                  return (
                    <li key={bill.name} className="flex items-center gap-2.5 py-2">
                      <span className={`flex h-7 w-7 items-center justify-center rounded-lg ${tint}`}>
                        <Icon className="h-3.5 w-3.5" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-[11px] font-semibold text-foreground">{bill.name}</span>
                        <span className="block text-[9px] text-muted">{bill.due}</span>
                      </span>
                      <span className="text-[11px] font-semibold tabular-nums text-foreground">{aud(bill.cents)}</span>
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        </div>
      </div>

      {/* Floating "receipt scanned" card */}
      <div className="animate-float absolute -bottom-16 right-3 sm:-bottom-10 flex w-60 items-center gap-3 rounded-2xl border border-border bg-card p-3 shadow-[0_25px_50px_-20px_rgba(15,23,42,0.35)] sm:-right-4 lg:-bottom-6 lg:w-64">
        <div className="scan-frame relative flex h-20 w-16 shrink-0 flex-col justify-between overflow-hidden rounded-md bg-secondary p-1.5 font-mono text-[6px] leading-tight text-muted">
          <span className="text-center font-sans text-[7px] font-bold text-foreground">{RECEIPT.store}</span>
          <span>
            {RECEIPT.date}
            <br />
            {RECEIPT.items.length} items
          </span>
          <span className="font-bold text-foreground">{aud(RECEIPT.total)}</span>
          <span className="scan-line" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1 text-[11px] font-semibold text-foreground">
            Receipt scanned <CheckCircle2 className="h-3.5 w-3.5 text-success" />
          </p>
          <div className="mt-1.5 flex items-center justify-between rounded-lg bg-secondary px-2 py-1.5">
            <span>
              <span className="block text-[10px] font-semibold text-foreground">{RECEIPT.store}</span>
              <span className="block text-[9px] text-muted">{RECEIPT.category}</span>
            </span>
            <span className="text-[11px] font-bold tabular-nums text-foreground">{aud(RECEIPT.total)}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
