'use client';

import { useEffect, useRef } from 'react';
import type { EDocumentStatus } from '@backend/shared/types';
import { ApiError, apiRequest, type DocumentStatusInfo } from '@/lib/receipts';

const FAST_MS = 3000;
const SLOW_MS = 10000;
const FAST_TICKS = 20;

/**
 * Polls GET /api/receipts/:id/status for the given in-flight documents and calls
 * `onChange` when any of them has moved on (or has been deleted). Pass an empty
 * map to stop; polling also stops on unmount.
 */
export function useDocumentPolling(inFlight: Record<string, EDocumentStatus>, onChange: () => void): void {
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  });

  const key = Object.entries(inFlight)
    .map(([id, status]) => `${id}:${status}`)
    .sort()
    .join(',');

  useEffect(() => {
    if (!key) return;
    const entries = key.split(',').map((entry) => entry.split(':') as [string, string]);
    let cancelled = false;
    let ticks = 0;
    let timer: ReturnType<typeof setTimeout>;

    const tick = async () => {
      const moved = await Promise.all(
        entries.map(([id, status]) =>
          apiRequest<DocumentStatusInfo>(`/api/receipts/${id}/status`).then(
            (info) => info.status !== status,
            // Gone counts as a change; a transient error does not.
            (error) => error instanceof ApiError && error.status === 404
          )
        )
      );
      if (cancelled) return;
      // The caller's reload changes `key`, which restarts (or ends) this effect.
      if (moved.some(Boolean)) onChangeRef.current();
      ticks += 1;
      timer = setTimeout(tick, ticks < FAST_TICKS ? FAST_MS : SLOW_MS);
    };

    timer = setTimeout(tick, FAST_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key]);
}
