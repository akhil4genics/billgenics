import { aud, SPENDING } from './demo-data';
import { MotionReveal, scaleIn } from './motion';

const RADIUS = 42;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const pct = (share: number) => `${(share * 100).toFixed(1)}%`;

function Donut() {
  let offset = 0;
  return (
    <div className="relative mx-auto h-44 w-44 shrink-0">
      <svg viewBox="0 0 100 100" className="h-full w-full -rotate-90" aria-hidden>
        {SPENDING.categories.map((c) => {
          const length = c.share * CIRCUMFERENCE;
          const segment = (
            <circle
              key={c.label}
              cx="50"
              cy="50"
              r={RADIUS}
              fill="none"
              stroke={c.color}
              strokeWidth="12"
              strokeDasharray={`${length} ${CIRCUMFERENCE - length}`}
              strokeDashoffset={-offset}
            />
          );
          offset += length;
          return segment;
        })}
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="font-display text-lg font-extrabold tabular-nums text-foreground">{aud(SPENDING.total)}</span>
        <span className="text-xs text-muted">Total</span>
      </div>
    </div>
  );
}

/* Intentionally dark in both themes — it is the page's contrast moment. */
export function SpendingInsights() {
  return (
    <section
      id="insights"
      aria-labelledby="insights-title"
      className="relative mt-16 scroll-mt-24 overflow-hidden bg-[#10153a] sm:mt-20 lg:mx-4 lg:rounded-[2rem] dark:border dark:border-border dark:bg-[#0d1230]"
    >
      <div aria-hidden className="pointer-events-none absolute -bottom-40 -right-24 h-96 w-96 rounded-full bg-accent/40 blur-3xl" />

      <div className="relative mx-auto grid max-w-7xl items-center gap-10 px-4 py-16 sm:px-6 lg:grid-cols-[0.8fr_1.2fr] lg:px-12 lg:py-20">
        <MotionReveal>
          <h2
            id="insights-title"
            className="font-display text-4xl font-extrabold leading-[1.08] tracking-tight text-white sm:text-5xl"
          >
            See where your
            <span className="block text-[#a5a0ff]">money goes.</span>
          </h2>
          <p className="mt-5 max-w-sm text-lg leading-relaxed text-slate-300">
            Get a clear view of your spending, spot trends and plan ahead with confidence.
          </p>
        </MotionReveal>

        <MotionReveal variants={scaleIn}>
          <figure className="rounded-3xl bg-card p-6 shadow-2xl sm:p-8">
            <figcaption className="font-display text-base font-bold text-foreground">
              Spending this month
              <span className="ml-2 text-xs font-medium text-muted">sample data</span>
            </figcaption>
            <div className="mt-6 flex flex-col items-center gap-8 sm:flex-row">
              <Donut />
              <table className="w-full text-sm">
                <thead className="sr-only">
                  <tr>
                    <th scope="col">Category</th>
                    <th scope="col">Amount</th>
                    <th scope="col">Share of total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {SPENDING.categories.map((c) => (
                    <tr key={c.label}>
                      <th scope="row" className="py-3 text-left font-medium text-foreground">
                        <span className="flex items-center gap-2.5">
                          <span aria-hidden className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: c.color }} />
                          {c.label}
                        </span>
                      </th>
                      <td className="py-3 text-right font-semibold tabular-nums text-foreground">{aud(c.cents)}</td>
                      <td className="w-16 py-3 text-right tabular-nums text-muted">{pct(c.share)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </figure>
        </MotionReveal>
      </div>
    </section>
  );
}
