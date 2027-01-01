'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Shared dialog chrome for the security modals: backdrop, title row with a close
 * button, Escape / backdrop dismissal, body scroll lock, a Tab focus trap, and
 * focus restored to whatever opened it. `locked` blocks dismissal while a
 * request is in flight.
 */
export function ModalShell({
  open,
  titleId,
  title,
  icon,
  iconTone = 'primary',
  locked = false,
  onClose,
  children,
}: {
  open: boolean;
  titleId: string;
  title: string;
  icon: ReactNode;
  iconTone?: 'primary' | 'danger' | 'success';
  locked?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);

  // Escape closes; Tab stays inside the dialog.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (!locked) onClose();
        return;
      }
      if (e.key !== 'Tab' || !panelRef.current) return;
      const items = Array.from(panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (!panelRef.current.contains(active)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, locked, onClose]);

  // Lock body scroll, move focus in, and hand focus back on close.
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    if (panelRef.current && !panelRef.current.contains(document.activeElement)) panelRef.current.focus();
    return () => {
      document.body.style.overflow = prevOverflow;
      opener?.focus();
    };
  }, [open]);

  if (!open) return null;

  const tone =
    iconTone === 'danger'
      ? 'bg-danger/10 text-danger'
      : iconTone === 'success'
        ? 'bg-success/10 text-success'
        : 'bg-primary/10 text-primary';

  return (
    <div
      className="fixed inset-0 z-[900] flex items-end justify-center bg-foreground/40 backdrop-blur-sm sm:items-center sm:p-4"
      onClick={() => !locked && onClose()}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="max-h-[92vh] w-full overflow-y-auto rounded-t-3xl border border-border bg-card p-5 shadow-[var(--shadow-card)] outline-none sm:max-w-md sm:rounded-3xl sm:p-7"
      >
        <div className="mb-2 flex items-center justify-between gap-3">
          <h2 id={titleId} className="flex min-w-0 items-center gap-2.5 font-display text-lg font-bold text-foreground">
            <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${tone}`} aria-hidden>
              {icon}
            </span>
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            disabled={locked}
            aria-label="Close"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <X className="h-5 w-5" aria-hidden />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/* Shared control styles for the security dialogs and page. */
export const primaryButton =
  'inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-primary px-5 py-2.5 text-sm font-semibold text-white shadow-[var(--shadow-primary)] transition-all hover:bg-primary-hover hover:shadow-[var(--shadow-primary-hover)] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-primary/30 disabled:cursor-not-allowed disabled:opacity-60';
export const secondaryButton =
  'inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-border bg-card px-5 py-2.5 text-sm font-semibold text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-primary/20 disabled:cursor-not-allowed disabled:opacity-60';
export const dangerButton =
  'inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-danger px-5 py-2.5 text-sm font-semibold text-white transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-danger/30 disabled:cursor-not-allowed disabled:opacity-60';
export const codeInput =
  'min-h-[48px] w-full rounded-xl border border-border bg-background px-4 py-3 text-foreground shadow-sm outline-none transition placeholder:text-muted/70 focus:border-primary focus:ring-4 focus:ring-primary/15 disabled:cursor-not-allowed disabled:opacity-60';
export const inlineError = 'rounded-xl border border-danger/25 bg-danger/8 px-3.5 py-2.5 text-sm text-danger';
export const inlineNotice = 'rounded-xl border border-success/25 bg-success/8 px-3.5 py-2.5 text-sm text-success';
