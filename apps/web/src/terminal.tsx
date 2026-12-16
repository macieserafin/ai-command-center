import { TERMINAL_PATH } from '@aicc/contracts';
import type { TerminalCommandId, TerminalResult } from '@aicc/contracts';
import { useState } from 'react';
import { api, ApiError } from './api';

interface Props {
  workspaceId?: string;
  commandId?: TerminalCommandId;
  model?: string;
  label?: string;
  className?: string;
}

/** Opens the system terminal in the project (or the home folder), optionally running a catalogue command. */
export function TerminalButton({ workspaceId, commandId, model, label, className = '' }: Props) {
  const [result, setResult] = useState<TerminalResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function open() {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await api<TerminalResult>(TERMINAL_PATH, { method: 'POST', body: JSON.stringify({ workspaceId, commandId, model }) }));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Nie udało się otworzyć terminala.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <span className="terminal-action">
      <button type="button" className={className} onClick={() => void open()} disabled={busy}>
        {label ?? (commandId ? '▶ Uruchom w terminalu' : '⌨ Otwórz terminal')}
      </button>
      {result?.state === 'copy' && (
        <span className="small" role="status">
          Nie znaleziono terminala. Otwórz go sam w <code>{result.directory}</code>{result.command && <> i wpisz <code>{result.command}</code></>}.
        </span>
      )}
      {error && <span className="field-error small" role="alert">{error}</span>}
    </span>
  );
}
