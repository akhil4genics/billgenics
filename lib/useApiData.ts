'use client';

import { useCallback, useEffect, useState } from 'react';
import { ApiError, apiRequest, errorMessage } from '@/lib/receipts';

export interface ApiQuery<T> {
  /** The latest data. While a request for a different path is in flight this is still the previous data. */
  data: T | null;
  loading: boolean;
  error: string | null;
  /** Fetch the same path again, keeping the current data on screen meanwhile. */
  reload: () => void;
  /** Replace the data locally, e.g. with the document a PATCH returned. */
  mutate: (update: (current: T | null) => T | null) => void;
}

interface Result<T> {
  key: string | null;
  path: string | null;
  data: T | null;
  error: string | null;
}

/**
 * Loads one authenticated GET endpoint. Pass null to wait (e.g. until the session is ready).
 * A failed background reload keeps the data already shown; a failed load of a new path,
 * or a 404, clears it.
 */
export function useApiData<T>(path: string | null, fallbackError = 'Failed to load'): ApiQuery<T> {
  const [attempt, setAttempt] = useState(0);
  const key = path === null ? null : `${path}#${attempt}`;
  const [result, setResult] = useState<Result<T>>({ key: null, path: null, data: null, error: null });

  useEffect(() => {
    if (path === null || key === null) return;
    let cancelled = false;
    apiRequest<T>(path).then(
      (data) => {
        if (!cancelled) setResult({ key, path, data, error: null });
      },
      (error) => {
        if (cancelled) return;
        const gone = error instanceof ApiError && error.status === 404;
        setResult((previous) => ({
          key,
          path,
          data: previous.path === path && !gone ? previous.data : null,
          error: errorMessage(error, fallbackError),
        }));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [path, key, fallbackError]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  const mutate = useCallback((update: (current: T | null) => T | null) => setResult((previous) => ({ ...previous, data: update(previous.data) })), []);

  return {
    data: result.data,
    loading: key !== null && result.key !== key,
    error: result.key === key ? result.error : null,
    reload,
    mutate,
  };
}
