import {
  ArrowRight,
  CalendarDays,
  CheckCircle2,
  Plus,
  Repeat,
  ScanLine,
  ShoppingCart,
  Tag,
  Users,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { aud, CALENDAR_WEEK, RECEIPT, RECURRING, SPLIT } from './demo-data';
import { MotionChild, MotionReveal, MotionStagger } from './motion';
import { IconTile, SectionTitle } from './primitives';

/* ─── Bento card shell ────────────────────────────────────────────────────── */
function BentoCard({
  icon,
  title,
  description,
  children,
  className = '',
  headerAside,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  children?: ReactNode;
  className?: string;
  headerAside?: ReactNode;
}) {
  return (
    <MotionChild as="li" className={`card-interactive flex flex-col p-6 sm:p-7 ${className}`}>
      <div className="flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex items-start gap-4">
          <IconTile>{icon}</IconTile>
          <div>
            <h3 className="font-display text-lg font-bold text-foreground">{title}</h3>
            <p className="mt-1 max-w-xs text-sm leading-relaxed text-muted">{description}</p>
          </div>
        </div>
        {headerAside}
      </div>
      {children}
    </MotionChild>
  );
}

/* ─── Receipt → extracted data ────────────────────────────────────────────── */
function ReceiptScanDemo() {
  const extracted = [
    { icon: ShoppingCart, value: RECEIPT.store },
    { icon: Tag, value: RECEIPT.category },
    { icon: CalendarDays, value: RECEIPT.date },
  ];

  return (
    <div
      role="img"
      aria-label={`Example: a ${RECEIPT.store} receipt with ${RECEIPT.items.length} items is scanned and turned into a ${RECEIPT.category} expense dated ${RECEIPT.date} totalling ${aud(RECEIPT.total)}.`}
      className="mt-7 grid flex-1 items-center gap-4 sm:grid-cols-[1fr_auto_1fr]"
    >
      {/* Paper receipt */}
      <div className="rounded-2xl bg-gradient-to-br from-amber-100 to-orange-200 p-4 dark:from-amber-900/30 dark:to-orange-900/20">
        <div className="scan-frame relative -rotate-2 overflow-hidden rounded-md bg-white px-4 py-4 font-mono text-[11px] leading-relaxed text-slate-700 shadow-lg">
          <p className="text-center font-sans text-base font-extrabold text-slate-900">{RECEIPT.store}</p>
          <p className="mt-2 text-[10px] text-slate-500">
            {RECEIPT.date} {RECEIPT.time}
          </p>
          <div className="mt-2 border-t border-dashed border-slate-300 pt-2">
            {RECEIPT.items.map((item) => (
              <p key={item.name} className="flex justify-between gap-3">
                <span className="truncate">{item.name}</span>
                <span className="tabular-nums">{(item.cents / 100).toFixed(2)}</span>
              </p>
            ))}
          </div>
          <p className="mt-2 flex justify-between border-t border-dashed border-slate-300 pt-2 font-bold text-slate-900">
            <span>Total</span>
            <span className="tabular-nums">{aud(RECEIPT.total)}</span>
          </p>
          <span className="scan-line" />
        </div>
      </div>

      <ArrowRight className="mx-auto h-5 w-5 rotate-90 text-muted sm:rotate-0" />

      {/* Extracted result */}
      <MotionStagger className="overflow-hidden rounded-2xl border border-border bg-background">
        <MotionChild className="flex items-center gap-2 bg-success/15 px-4 py-3 text-sm font-semibold text-foreground">
          <CheckCircle2 className="h-4 w-4 text-success" />
          Extracted successfully
        </MotionChild>
        {extracted.map(({ icon: Icon, value }) => (
          <MotionChild key={value} className="flex items-center gap-3 border-t border-border px-4 py-3 text-sm text-foreground">
            <Icon className="h-4 w-4 text-muted" />
            {value}
          </MotionChild>
        ))}
        <MotionChild className="m-2 flex items-center justify-between rounded-xl bg-success/15 px-3 py-2.5 text-sm text-foreground">
          <span>Total</span>
          <span className="font-bold tabular-nums">{aud(RECEIPT.total)}</span>
        </MotionChild>
      </MotionStagger>
    </div>
  );
}

/* ─── Week strip with due-date markers ────────────────────────────────────── */
function CalendarWeek() {
  const dueByDay = new Map(CALENDAR_WEEK.due.map((b) => [b.day, b]));
  const summary = CALENDAR_WEEK.due.map((b) => `${b.name} ${aud(b.cents)} on the ${b.day}th`).join(', ');

  return (
    <div
      role="img"
      aria-label={`Example week in ${CALENDAR_WEEK.label} with bills due: ${summary}.`}
      className="w-full shrink-0 sm:w-64"
    >
      <p className="text-center text-sm font-bold text-foreground">{CALENDAR_WEEK.label}</p>
      <div className="mt-3 grid grid-cols-7 gap-1 text-center">
        {CALENDAR_WEEK.weekdays.map((d) => (
          <span key={d} className="text-[11px] font-medium text-muted">
            {d[0]}
          </span>
        ))}
        {CALENDAR_WEEK.days.map((day) => {
          const due = dueByDay.has(day);
          return (
            <span
              key={day}
              className={`mx-auto flex h-8 w-8 items-center justify-center rounded-full text-sm tabular-nums ${
                due ? 'bg-primary font-bold text-white' : 'text-foreground'
              }`}
            >
              {day}
            </span>
          );
        })}
      </div>
      <ul className="mt-3 space-y-1">
        {CALENDAR_WEEK.due.map((b) => (
          <li key={b.name} className="flex items-center justify-between text-xs text-muted">
            <span className="flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 rounded-full bg-primary" />
              {b.name} · {b.day} Mar
            </span>
            <span className="font-semibold tabular-nums text-foreground">{aud(b.cents)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ─── Shared expense split ────────────────────────────────────────────────── */
const AVATAR_TINTS = ['bg-primary', 'bg-sky-500', 'bg-accent'];

function SplitDemo() {
  return (
    <div
      role="img"
      aria-label={`Example: ${SPLIT.name} costs ${aud(SPLIT.total)} split between ${SPLIT.members.length} people, so your share is ${aud(SPLIT.share)}.`}
      className="mt-6 flex flex-1 flex-col justify-end"
    >
      <div className="flex items-center gap-1.5">
        {SPLIT.members.map((m, i) => (
          <span
            key={m}
            className={`flex h-9 w-9 items-center justify-center rounded-full text-[11px] font-bold text-white ${AVATAR_TINTS[i % AVATAR_TINTS.length]}`}
          >
            {m}
          </span>
        ))}
        <span className="flex h-9 w-9 items-center justify-center rounded-full border border-dashed border-border text-primary">
          <Plus className="h-4 w-4" />
        </span>
      </div>
      <div className="mt-4 overflow-hidden rounded-xl border border-border bg-background text-sm">
        <p className="flex justify-between px-3 py-2.5 text-foreground">
          <span>{SPLIT.name}</span>
          <span className="font-semibold tabular-nums">{aud(SPLIT.total)}</span>
        </p>
        <p className="m-1.5 flex justify-between rounded-lg bg-success/15 px-2.5 py-2 text-foreground">
          <span>Your share (1/{SPLIT.members.length})</span>
          <span className="font-bold tabular-nums">{aud(SPLIT.share)}</span>
        </p>
      </div>
    </div>
  );
}

/* ─── Recurring schedules ─────────────────────────────────────────────────── */
function RecurringDemo() {
  return (
    <div
      role="img"
      aria-label={`Example recurring bills: ${RECURRING.map((r) => `${r.name} ${aud(r.cents)} ${r.cadence.toLowerCase()}`).join(', ')}.`}
      className="mt-6 flex flex-1 flex-col justify-end gap-2"
    >
      {RECURRING.map((r) => (
        <div key={r.name} className="rounded-xl border border-border bg-background px-3 py-2.5">
          <p className="flex items-baseline justify-between gap-2 text-sm font-semibold text-foreground">
            <span className="truncate">{r.name}</span>
            <span className="tabular-nums">{aud(r.cents)}</span>
          </p>
          <p className="mt-0.5 text-[11px] text-muted">
            {r.cadence} · {r.next}
          </p>
        </div>
      ))}
    </div>
  );
}

/* ─── Section ─────────────────────────────────────────────────────────────── */
export function Features() {
  return (
    <section id="features" aria-labelledby="features-title" className="scroll-mt-24 py-16 sm:py-20">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <MotionReveal className="text-center">
          <SectionTitle id="features-title" accent="stay ahead">
            Everything you need to
          </SectionTitle>
        </MotionReveal>

        <MotionStagger as="ul" className="mt-12 grid gap-5 sm:grid-cols-2 lg:grid-cols-4 lg:grid-rows-[auto_1fr]">
          <BentoCard
            className="sm:col-span-2 lg:row-span-2"
            icon={<ScanLine className="h-5 w-5" />}
            title="AI Receipt Scanning"
            description="Turn any receipt into clean, organised expenses in seconds."
          >
            <ReceiptScanDemo />
          </BentoCard>

          <BentoCard
            className="sm:col-span-2"
            icon={<CalendarDays className="h-5 w-5" />}
            title="Payment Calendar"
            description="See what's due and never miss a bill."
            headerAside={<CalendarWeek />}
          />

          <BentoCard
            icon={<Users className="h-5 w-5" />}
            title="Shared Expenses"
            description="Split costs with friends and keep it fair."
          >
            <SplitDemo />
          </BentoCard>

          <BentoCard
            icon={<Repeat className="h-5 w-5" />}
            title="Recurring Bills"
            description="Set and forget your regular payments."
          >
            <RecurringDemo />
          </BentoCard>
        </MotionStagger>
      </div>
    </section>
  );
}
