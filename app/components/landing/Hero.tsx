import { Home, Layers, ShoppingCart, Zap } from 'lucide-react';
import { HeroDashboard } from './HeroDashboard';
import { MotionReveal, scaleIn } from './motion';
import { GhostCTA, PrimaryCTA } from './primitives';

const EVERYDAY_BILLS = [
  { label: 'Groceries', icon: ShoppingCart },
  { label: 'Utilities', icon: Zap },
  { label: 'Rent', icon: Home },
  { label: 'Subscriptions', icon: Layers },
];

export function Hero() {
  return (
    <section aria-labelledby="hero-title" className="relative overflow-hidden pt-28 sm:pt-32">
      {/* Soft lavender backdrop */}
      <div aria-hidden className="pointer-events-none absolute inset-0 -z-10">
        <div className="absolute inset-0 bg-gradient-to-b from-primary/[0.07] via-accent/[0.04] to-transparent" />
        <div className="absolute -right-32 top-8 h-[34rem] w-[34rem] rounded-full bg-accent/20 blur-3xl dark:bg-accent/10" />
      </div>

      <div className="mx-auto grid max-w-7xl items-center gap-14 px-4 sm:px-6 lg:grid-cols-[0.9fr_1.1fr] lg:gap-12 lg:px-8">
        <MotionReveal>
          <h1
            id="hero-title"
            className="font-display text-5xl font-extrabold leading-[1.02] tracking-tight text-foreground sm:text-6xl lg:text-[3.5rem] xl:text-[4.25rem]"
          >
            Your bills.
            <span className="text-gradient block whitespace-nowrap pb-1">Under control.</span>
          </h1>
          <p className="mt-6 max-w-md text-lg leading-relaxed text-muted">
            Scan receipts, stay ahead of payments and split expenses — all in one place.
          </p>
          <div className="mt-8 flex flex-wrap items-center gap-3">
            <PrimaryCTA href="/signup">Get started free</PrimaryCTA>
            <GhostCTA href="/#how-it-works">See how it works</GhostCTA>
          </div>
        </MotionReveal>

        <MotionReveal variants={scaleIn} className="pb-4">
          <HeroDashboard />
          <p className="mt-20 text-center text-xs text-muted sm:mt-14 lg:mt-10 lg:text-left">
            Product preview shown with sample data.
          </p>
        </MotionReveal>
      </div>

      {/* Everyday bills strip */}
      <div className="mx-auto mt-6 max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="flex flex-col items-center gap-5 border-t border-border py-8 lg:flex-row lg:gap-10">
          <p className="font-display text-base font-bold text-foreground">Built for everyday Australian bills</p>
          <span aria-hidden className="hidden h-6 w-px bg-border lg:block" />
          <ul className="flex flex-1 flex-wrap items-center justify-center gap-x-8 gap-y-4 lg:justify-between">
            {EVERYDAY_BILLS.map(({ label, icon: Icon }) => (
              <li key={label} className="flex items-center gap-2.5 text-sm font-medium text-foreground">
                <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/10 text-primary">
                  <Icon aria-hidden className="h-4 w-4" />
                </span>
                {label}
              </li>
            ))}
          </ul>
        </div>
      </div>
    </section>
  );
}
