import { BarChart3, ChevronRight, FileText, Smartphone } from 'lucide-react';
import { MotionChild, MotionReveal, MotionStagger } from './motion';
import { SectionTitle } from './primitives';

const STEPS = [
  { icon: Smartphone, title: 'Scan or upload', body: 'Take a photo or upload a receipt.' },
  { icon: FileText, title: 'Review the details', body: 'AI extracts the key information for you to check.' },
  { icon: BarChart3, title: 'Track and plan', body: "See your spending, upcoming bills and what's due next." },
];

export function HowItWorks() {
  return (
    <section id="how-it-works" aria-labelledby="how-title" className="scroll-mt-24 px-4 sm:px-6 lg:px-8">
      <div className="mx-auto max-w-7xl rounded-[2rem] bg-primary/[0.07] px-6 py-12 sm:px-10 dark:bg-primary/10">
        <MotionReveal className="text-center">
          <SectionTitle id="how-title">From receipt to organised in seconds</SectionTitle>
        </MotionReveal>

        <MotionStagger as="ul" className="mt-10 grid gap-8 lg:grid-cols-3 lg:gap-4">
          {STEPS.map(({ icon: Icon, title, body }, i) => (
            <MotionChild as="li" key={title} className="flex items-center gap-4">
              <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-primary/15 text-primary">
                <Icon aria-hidden className="h-6 w-6" />
              </span>
              <div className="flex-1">
                <h3 className="font-display text-base font-bold text-foreground">
                  <span className="sr-only">Step {i + 1}: </span>
                  {title}
                </h3>
                <p className="mt-0.5 text-sm leading-relaxed text-muted">{body}</p>
              </div>
              {i < STEPS.length - 1 && (
                <ChevronRight aria-hidden className="hidden h-5 w-5 shrink-0 text-primary/60 lg:block" />
              )}
            </MotionChild>
          ))}
        </MotionStagger>
      </div>
    </section>
  );
}
