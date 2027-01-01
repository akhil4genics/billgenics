'use client';

import { AlertTriangle, Copy, Download } from 'lucide-react';
import toast from 'react-hot-toast';
import { primaryButton, secondaryButton } from './ModalShell';

/**
 * One-time display of freshly generated backup codes.
 *
 * The backend only ever returns the plaintext codes once, so this panel is the
 * user's only chance to save them — hence the copy/download affordances. The
 * codes live in component state only; they are never persisted by the browser.
 */
export function BackupCodesPanel({ codes, onDone }: { codes: string[]; onDone?: () => void }) {
  const copyAll = async () => {
    try {
      await navigator.clipboard.writeText(codes.join('\n'));
      toast.success('Backup codes copied');
    } catch {
      toast.error('Could not copy — select the codes and copy manually');
    }
  };

  const download = () => {
    try {
      const body = [
        'BillGenics backup codes',
        `Generated ${new Date().toLocaleString()}`,
        'Each code can be used once.',
        '',
        ...codes,
        '',
      ].join('\n');
      const url = URL.createObjectURL(new Blob([body], { type: 'text/plain' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = 'billgenics-backup-codes.txt';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      toast.error('Could not download the codes');
    }
  };

  return (
    <div className="space-y-4">
      <p className="flex items-start gap-2 rounded-2xl border border-warning/30 bg-warning/10 px-3.5 py-3 text-xs leading-relaxed text-foreground">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
        <span>Each code works once. Save them somewhere safe — this is the only time they&apos;re shown.</span>
      </p>

      <ul
        aria-label="Backup codes"
        className="grid grid-cols-2 gap-2 rounded-2xl border border-border bg-secondary p-3"
      >
        {codes.map((c) => (
          <li key={c} className="select-all text-center font-mono text-sm tracking-wide text-foreground">
            {c}
          </li>
        ))}
      </ul>

      <div className="flex flex-col gap-2 sm:flex-row">
        <button type="button" onClick={copyAll} className={`${secondaryButton} flex-1`}>
          <Copy className="h-4 w-4" aria-hidden /> Copy all
        </button>
        <button type="button" onClick={download} className={`${secondaryButton} flex-1`}>
          <Download className="h-4 w-4" aria-hidden /> Download .txt
        </button>
      </div>

      {onDone && (
        <button type="button" onClick={onDone} className={`${primaryButton} w-full`}>
          I&apos;ve saved these
        </button>
      )}
    </div>
  );
}
