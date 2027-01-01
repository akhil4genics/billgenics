import type { Metadata } from 'next';
import { AuthRedirect } from './components/landing/AuthRedirect';
import { ClosingCta } from './components/landing/ClosingCta';
import { Features } from './components/landing/Features';
import { Hero } from './components/landing/Hero';
import { HowItWorks } from './components/landing/HowItWorks';
import { LandingFooter } from './components/landing/LandingFooter';
import { LandingNav } from './components/landing/LandingNav';
import { SpendingInsights } from './components/landing/SpendingInsights';

const DESCRIPTION =
  'Scan receipts with AI, see what bills are due, schedule recurring payments and split shared expenses — a bill tracker built for everyday Australian bills.';

export const metadata: Metadata = {
  title: { absolute: 'BillGenics — Your bills. Under control.' },
  description: DESCRIPTION,
  alternates: { canonical: '/' },
};

const jsonLd = {
  '@context': 'https://schema.org',
  '@type': 'WebApplication',
  name: 'BillGenics',
  url: 'https://billgenics.com',
  applicationCategory: 'FinanceApplication',
  operatingSystem: 'Web',
  description: DESCRIPTION,
  featureList: [
    'AI-powered receipt scanning',
    'Payment calendar and due-date reminders',
    'Recurring bill schedules',
    'Shared expense splitting',
    'Spending breakdown by category',
  ],
};

export default function Home() {
  return (
    <div className="min-h-screen overflow-x-clip bg-background font-sans">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />
      <AuthRedirect />
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded-full focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-white"
      >
        Skip to content
      </a>
      <LandingNav />
      <main id="main">
        <Hero />
        <Features />
        <HowItWorks />
        <SpendingInsights />
        <ClosingCta />
      </main>
      <LandingFooter />
    </div>
  );
}
