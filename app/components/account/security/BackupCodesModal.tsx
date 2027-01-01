'use client';

import { ShieldCheck } from 'lucide-react';
import { BackupCodesPanel } from './BackupCodesPanel';
import { ModalShell } from './ModalShell';

/** View-once modal for a freshly generated set of backup codes. */
export function BackupCodesModal({
  open,
  codes,
  onClose,
}: {
  open: boolean;
  codes: string[] | null;
  onClose: () => void;
}) {
  const visible = open && !!codes && codes.length > 0;

  return (
    <ModalShell
      open={visible}
      titleId="backup-codes-title"
      title="Your backup codes"
      icon={<ShieldCheck className="h-5 w-5" />}
      iconTone="success"
      onClose={onClose}
    >
      <p className="mb-5 text-sm text-muted">Use one of these if you ever lose access to your other methods.</p>
      {codes && <BackupCodesPanel codes={codes} onDone={onClose} />}
    </ModalShell>
  );
}
