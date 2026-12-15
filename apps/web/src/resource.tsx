import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

export type Resource<T> =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'ready'; data: T };

export function useResource<T>(load: () => Promise<T>, key: string | null, refreshMs?: (data: T) => number | null) {
  const [resource, setResource] = useState<Resource<T>>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const loader = useRef(load);
  loader.current = load;
  const interval = useRef(refreshMs);
  interval.current = refreshMs;

  useEffect(() => {
    if (key === null) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setResource((current) => (current.state === 'ready' ? current : { state: 'loading' }));

    async function run() {
      try {
        const data = await loader.current();
        if (!active) return;
        setResource({ state: 'ready', data });
        const next = interval.current?.(data);
        if (next) timer = setTimeout(run, next);
      } catch (error) {
        if (active) setResource({ state: 'error', message: error instanceof Error ? error.message : 'Nieznany błąd.' });
      }
    }

    void run();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [key, attempt]);

  const reload = useCallback(() => setAttempt((value) => value + 1), []);
  return { resource, reload };
}

export function Loading({ label }: { label: string }) {
  return <p className="muted" role="status" aria-live="polite">{label}</p>;
}

export function ErrorNotice({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="notice notice-error" role="alert">
      <p>{message}</p>
      {onRetry && <button type="button" onClick={onRetry}>Spróbuj ponownie</button>}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="notice notice-empty">{children}</div>;
}
