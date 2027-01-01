import { MotionReveal } from './motion';
import { PrimaryCTA, SectionTitle } from './primitives';

export function ClosingCta() {
  return (
    <section id="about" aria-labelledby="about-title" className="relative scroll-mt-24 overflow-hidden py-20 sm:py-24">
      <div aria-hidden className="pointer-events-none absolute -bottom-40 -left-32 h-80 w-[36rem] rounded-full bg-accent/15 blur-3xl" />
      <MotionReveal className="relative mx-auto flex max-w-5xl flex-col items-center px-4 text-center sm:px-6">
        <SectionTitle id="about-title" accent="More peace of mind.">
          Less bill stress.
        </SectionTitle>
        <p className="mt-5 max-w-xl text-base leading-relaxed text-muted sm:text-lg">
          BillGenics is a bill tracker made for Australian households. AI-powered receipt scanning, recurring bill
          schedules, due-date reminders and shared expenses live together, so you always know what&apos;s been spent
          and what&apos;s coming next.
        </p>
        <PrimaryCTA href="/signup" className="mt-8">
          Get started free
        </PrimaryCTA>
      </MotionReveal>
    </section>
  );
}
