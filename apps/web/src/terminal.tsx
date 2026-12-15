import { TERMINAL_PATH } from '@aicc/contracts';
import type { TerminalCommandId, TerminalResult } from '@aicc/contracts';
import { useEffect, useId, useRef, useState } from 'react';
import { api, ApiError } from './api';

interface Props {
  workspaceId?: string;
  commandId?: TerminalCommandId;
  model?: string;
  label?: string;
  className?: string;
  /** The exact command, for commands the owner confirms before they run (remote scripts, sudo). */
  confirmCommand?: string;
}

/** Opens the system terminal in the project (or the home folder), optionally running a catalogue command. */
export function TerminalButton({ workspaceId, commandId, model, label, className = '', confirmCommand }: Props) {
  const [result, setResult] = useState<TerminalResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  async function open(confirmed = false) {
    if (confirmCommand && !confirmed) {
      setAsking(true);
      return;
    }
    setAsking(false);
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await api<TerminalResult>(TERMINAL_PATH, { method: 'POST', body: JSON.stringify({ workspaceId, commandId, model, ...(confirmed ? { confirmed: true } : {}) }) }));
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
      {confirmCommand && <ConfirmDialog open={asking} command={confirmCommand} onCancel={() => setAsking(false)} onConfirm={() => void open(true)} />}
    </span>
  );
}

/** Shows the exact command and where its script comes from before AICC runs it. */
function ConfirmDialog({ open, command, onCancel, onConfirm }: { open: boolean; command: string; onCancel: () => void; onConfirm: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    if (open) dialog.current?.showModal();
    else dialog.current?.close();
  }, [open]);
  const sources = [...new Set([...command.matchAll(/https?:\/\/[^\s/'"|]+/g)].map((match) => match[0]))];
  return (
    <dialog ref={dialog} aria-labelledby={`${id}-title`} onClose={onCancel}>
      <h2 id={`${id}-title`}>Uruchomić to polecenie?</h2>
      <p><code className="confirm-command">{command}</code></p>
      <p className="muted small">
        {sources.length > 0 ? <>Polecenie pobiera i uruchamia skrypt z {sources.join(', ')}. </> : null}
        {command.includes('sudo') ? 'Poprosi o hasło administratora w terminalu. ' : ''}
        Uruchom je tylko, jeśli ufasz temu źródłu.
      </p>
      <div className="actions">
        <button type="button" className="ghost" onClick={onCancel} autoFocus>Anuluj</button>
        <button type="button" className="primary" onClick={onConfirm}>Uruchom w terminalu</button>
      </div>
    </dialog>
  );
}
