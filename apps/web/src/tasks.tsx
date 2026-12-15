import { cancelPath, MAXIMUM_PROMPT_LENGTH, RUNS_PATH, runEventsPath, runPath, SETTINGS_PATH } from '@aicc/contracts';
import type { AppSettings, Run, RunEvent, Workspace } from '@aicc/contracts';
import { useEffect, useId, useState } from 'react';
import type { FormEvent } from 'react';
import { AgentPicker, agentChoice, notifyChange, useAgentSelection, useChanges, useProviders } from './agents';
import { api, openSession } from './api';
import { ProviderBadge, UsageFacts } from './providers';
import { Empty, ErrorNotice, Loading, useResource } from './resource';
import { minutes } from './settings';
import { formatTime, isActive, isKnownStatus, StatusBadge } from './status';

export const pollMs = 1500;

export function listRuns(workspaceId: string) {
  return api<Run[]>(`${RUNS_PATH}?workspaceId=${encodeURIComponent(workspaceId)}`);
}

/** Standalone tasks: one prompt, one run, no chat history. */
export function Tasks({ workspace }: { workspace: Workspace }) {
  const providers = useProviders();
  const runs = useResource(() => listRuns(workspace.id), `runs-${workspace.id}`,
    (data) => (data.some((run) => isActive(run.status)) ? pollMs : null));
  useChanges(runs.reload);
  const [prompt, setPrompt] = useState('');
  const { provider, model, setProvider, setModel } = useAgentSelection(providers.resource);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const promptId = useId();
  const choice = agentChoice(providers.resource, provider, model);

  async function start(event: FormEvent) {
    event.preventDefault();
    if (!prompt.trim()) {
      setError('Wpisz treść zadania.');
      return;
    }
    if (!choice.ready) {
      setError(`${choice.name} nie jest gotowy. Sprawdź połączenie w ustawieniach.`);
      return;
    }
    setStarting(true);
    setError(null);
    try {
      const run = await api<Run>(RUNS_PATH, {
        method: 'POST',
        headers: { 'idempotency-key': crypto.randomUUID() },
        body: JSON.stringify(provider === 'demo'
          ? { workspaceId: workspace.id, prompt }
          : { workspaceId: workspace.id, prompt, provider, ...(choice.selectedModel ? { model: choice.selectedModel } : {}) }),
      });
      setPrompt('');
      notifyChange();
      location.hash = `#/runy/${run.id}`;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Nieznany błąd.');
    } finally {
      setStarting(false);
    }
  }

  return (
    <>
      <section className="card" aria-labelledby="start-heading">
        <h2 id="start-heading">Nowe zadanie</h2>
        <p className="muted small">Zadanie to jedno polecenie bez historii rozmowy. Do rozmowy z agentem użyj czatu.</p>
        <form onSubmit={start} noValidate>
          <AgentPicker providers={providers} provider={provider} model={model} onProvider={setProvider} onModel={setModel} />
          <label htmlFor={promptId}>Zadanie</label>
          <textarea id={promptId} value={prompt} onChange={(event) => setPrompt(event.target.value)} maxLength={MAXIMUM_PROMPT_LENGTH} rows={3} />
          {error && <p className="field-error" role="alert">{error}</p>}
          <div className="actions">
            {/* Wait for the provider check: submitting before it ends would report a ready provider as unavailable. */}
            <button type="submit" className="primary" disabled={starting || (provider !== 'demo' && providers.resource.state === 'loading')}>
              {starting ? 'Uruchamianie…' : 'Uruchom'}
            </button>
          </div>
        </form>
      </section>
      <section aria-labelledby="runs-heading" className="stack">
        <h2 id="runs-heading">Uruchomienia</h2>
        {runs.resource.state === 'loading' && <Loading label="Ładowanie uruchomień…" />}
        {runs.resource.state === 'error' && <ErrorNotice message={runs.resource.message} onRetry={runs.reload} />}
        {runs.resource.state === 'ready' && runs.resource.data.length === 0 && <Empty><p>Ten projekt nie ma jeszcze zadań.</p></Empty>}
        {runs.resource.state === 'ready' && runs.resource.data.length > 0 && (
          <ul className="rows">
            {runs.resource.data.map((run) => (
              <li key={run.id}>
                <span className="grow">
                  <a className="title" href={`#/runy/${run.id}`}>Run {run.id.slice(0, 8)}</a>
                  <span className="muted small">{formatTime(run.createdAt)}</span>
                </span>
                <ProviderBadge provider={run.provider} model={run.model} />
                <StatusBadge status={run.status} />
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

type StreamState = 'connecting' | 'open' | 'reconnecting' | 'closed' | 'failed';

/** Live events of one run over SSE, with replay after a reconnect. */
export function useRunEvents(runId: string) {
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [stream, setStream] = useState<StreamState>('connecting');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let source: EventSource | undefined;
    let active = true;
    setEvents([]);
    setStream('connecting');
    openSession(attempt > 0).then(() => {
      if (!active) return;
      source = new EventSource(runEventsPath(runId));
      source.onopen = () => setStream('open');
      source.onmessage = (message) => {
        const event = JSON.parse(message.data) as RunEvent;
        setEvents((current) => (current.some((known) => known.id === event.id) ? current : [...current, event]));
        if (isKnownStatus(event.kind) && !isActive(event.kind)) {
          setStream('closed');
          source?.close();
        }
      };
      source.onerror = () => {
        if (source?.readyState === EventSource.CLOSED) {
          setStream((current) => (current === 'closed' ? 'closed' : 'failed'));
        } else {
          setStream((current) => (current === 'closed' ? 'closed' : 'reconnecting'));
        }
      };
    }, () => active && setStream('failed'));
    return () => {
      active = false;
      source?.close();
    };
  }, [runId, attempt]);

  return { events, stream, retry: () => setAttempt((value) => value + 1) };
}

export const streamText: Record<StreamState, string> = {
  connecting: 'Łączenie ze strumieniem zdarzeń…',
  open: 'Strumień zdarzeń na żywo',
  reconnecting: 'Utracono połączenie. Ponowne łączenie, znane zdarzenia pozostają…',
  closed: 'Run zakończony. Historia jest kompletna.',
  failed: 'Strumień zdarzeń jest niedostępny. Stan może być nieaktualny.',
};

export function Timeline({ events }: { events: RunEvent[] }) {
  const timeline = events.filter((event) => event.kind !== 'output' && event.kind !== 'thinking');
  if (timeline.length === 0) return <Empty><p>Brak zdarzeń do wyświetlenia.</p></Empty>;
  return (
    <ol className="events" aria-label="Oś zdarzeń">
      {timeline.map((event) => (
        <li key={event.id}>
          <time dateTime={event.at}>{formatTime(event.at)}</time>
          {event.kind === 'log' ? <span className="kind">log</span> : <StatusBadge status={event.kind} />}
          <span>{event.message}</span>
        </li>
      ))}
    </ol>
  );
}

/** Asks AICC to stop a run; the status then shows whether the agent confirmed. */
export function CancelButton({ runId, label = 'Anuluj', onCancelled }: { runId: string; label?: string; onCancelled?: () => void }) {
  const [state, setState] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [error, setError] = useState<string | null>(null);
  async function cancel() {
    setState('sending');
    setError(null);
    try {
      await api<Run>(cancelPath(runId), { method: 'POST', body: '{}' });
      setState('sent');
      onCancelled?.();
    } catch (caught) {
      setState('idle');
      setError(caught instanceof Error ? caught.message : 'Nie udało się anulować.');
    }
  }
  return (
    <>
      <button type="button" className="ghost" onClick={() => void cancel()} disabled={state !== 'idle'}>
        {state === 'idle' ? label : 'Anulowanie…'}
      </button>
      {error && <span className="small error-text" role="alert">{error}</span>}
    </>
  );
}

export function RunDetails({ runId }: { runId: string }) {
  const { resource, reload } = useResource(() => api<Run>(runPath(runId)), `run-${runId}`);
  const { events, stream, retry } = useRunEvents(runId);
  const settings = useResource(() => api<AppSettings>(SETTINGS_PATH), 'settings-limits');

  useEffect(() => {
    if (stream === 'closed') {
      reload();
      notifyChange();
    }
  }, [stream, reload]); // reload is stable (useCallback)

  if (resource.state === 'loading') return <Loading label="Ładowanie uruchomienia…" />;
  if (resource.state === 'error') return <ErrorNotice message={resource.message} onRetry={reload} />;

  const run = resource.data;
  const lastStatus = [...events].reverse().find((event) => event.kind !== 'log' && event.kind !== 'output')?.kind;
  const answer = events.filter((event) => event.kind === 'output').map((event) => event.message).join('');
  const status = lastStatus ?? run.status;
  const back = run.conversationId ? `#/czaty/${run.conversationId}` : `#/projekty/${run.workspaceId}/zadania`;

  return (
    <>
      <p className="crumbs"><a href={back}>← {run.conversationId ? 'Wróć do czatu' : 'Wróć do zadań projektu'}</a></p>
      <section className="card" aria-labelledby="run-heading">
        <div className="card-head">
          <h2 id="run-heading">Run {run.id.slice(0, 8)}</h2>
          <span className="card-actions">
            {(status === 'queued' || status === 'running') && <CancelButton runId={run.id} onCancelled={reload} />}
            <StatusBadge status={status} />
          </span>
        </div>
        <dl className="facts">
          <dt>Agent</dt><dd><ProviderBadge provider={run.provider} model={run.model} /></dd>
          <dt>Utworzono</dt><dd>{formatTime(run.createdAt)}</dd>
          <dt>Identyfikator</dt><dd><code>{run.id}</code></dd>
          <dt>Projekt</dt><dd><a href={`#/projekty/${run.workspaceId}`}>Otwórz projekt</a></dd>
          <UsageFacts run={run} />
          {run.provider !== 'demo' && settings.resource.state === 'ready' && (
            <><dt>Limit czasu</dt><dd>{minutes(settings.resource.data.timeoutsMs[run.provider])} · po nim run jest przerywany</dd></>
          )}
        </dl>
        {status === 'interrupted' && (
          <p className="notice notice-warning">Run został przerwany bez potwierdzenia skutku. Nie jest ponawiany automatycznie.</p>
        )}
        {status === 'cancelling' && (
          <p className="notice notice-info" role="status">AICC poprosiło agenta o zatrzymanie i czeka na potwierdzenie. Bez potwierdzenia run zostanie oznaczony jako przerwany.</p>
        )}
      </section>
      {(run.provider !== 'demo' || answer) && (
        <section className="card" aria-labelledby="answer-heading">
          <h2 id="answer-heading">Odpowiedź modelu</h2>
          {answer ? <div className="answer">{answer}</div> : <Empty><p>Model nie zwrócił jeszcze treści.</p></Empty>}
        </section>
      )}
      <section className="card" aria-labelledby="events-heading">
        <h2 id="events-heading">Zdarzenia</h2>
        <p role="status" className="muted small">{streamText[stream]}</p>
        {stream === 'failed' && <button type="button" onClick={retry}>Połącz ponownie</button>}
        {!(stream === 'failed' && events.length === 0) && <Timeline events={events} />}
      </section>
    </>
  );
}
