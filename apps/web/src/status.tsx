import { isFinishedRun } from '@aicc/contracts';
import type { RunStatus } from '@aicc/contracts';

const labels: Record<RunStatus, string> = {
  queued: 'W kolejce',
  running: 'W toku',
  cancelling: 'Anulowanie…',
  succeeded: 'Zakończony',
  failed: 'Błąd',
  cancelled: 'Anulowany',
  interrupted: 'Przerwany · skutek niepewny',
};

export function isKnownStatus(value: unknown): value is RunStatus {
  return typeof value === 'string' && Object.hasOwn(labels, value);
}

export function isActive(status: unknown): boolean {
  return isKnownStatus(status) && !isFinishedRun(status);
}

export function StatusBadge({ status }: { status: unknown }) {
  const known = isKnownStatus(status);
  return (
    <span className={`status status-${known ? status : 'unknown'}`}>
      {known ? labels[status] : 'Nieznany'}
    </span>
  );
}

export function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'nieznany czas' : date.toLocaleString('pl-PL');
}
