import { HEALTH_PATH, isControlPlaneHealth, RUNS_PATH, runEventsPath, runPath, WORKSPACES_PATH } from '@aicc/contracts';
import type { ProviderId, Run, RunEvent, Workspace } from '@aicc/contracts';
import { useEffect, useId, useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError, openSession } from './api';
import { Empty, ErrorNotice, Loading, useResource } from './resource';
import { loadProviders, ProviderBadge, ProviderCards, UsageFacts } from './providers';
import { formatTime, isActive, isKnownStatus, StatusBadge } from './status';

const pollMs = 1500;

function listRuns(workspaceId: string) {
  return api<Run[]>(`${RUNS_PATH}?workspaceId=${encodeURIComponent(workspaceId)}`);
}

function anyActive(runs: Run[]) {
  return runs.some((run) => isActive(run.status)) ? pollMs : null;
}

function Connection() {
  const [state, setState] = useState<'checking' | 'online' | 'unavailable'>('checking');

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const response = await fetch(HEALTH_PATH, { signal: AbortSignal.timeout(5000) });
        const body: unknown = response.ok ? await response.json() : null;
        if (active) setState(isControlPlaneHealth(body) ? 'online' : 'unavailable');
      } catch {
        if (active) setState('unavailable');
      }
      if (active) timer = setTimeout(check, 10_000);
    }
    void check();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);

  const text = {
    checking: 'Sprawdzanie połączenia…',
    online: 'Połączono z lokalnym serwerem',
    unavailable: 'Lokalny serwer jest niedostępny',
  }[state];
  return (
    <section className="card" aria-labelledby="connection-heading">
      <h2 id="connection-heading">Połączenie</h2>
      <p role="status" className={`connection connection-${state}`}>{text}</p>
    </section>
  );
}

interface ProjectSummary {
  workspace: Workspace;
  runs: Run[] | null;
}

async function loadOverview(): Promise<ProjectSummary[]> {
  const workspaces = await api<Workspace[]>(WORKSPACES_PATH);
  return Promise.all(workspaces.map(async (workspace) => ({
    workspace,
    runs: await listRuns(workspace.id).catch(() => null),
  })));
}

export function Overview() {
  const { resource, reload } = useResource(loadOverview, 'overview', (projects) =>
    projects.some((project) => project.runs?.some((run) => isActive(run.status))) ? pollMs : null);

  return (
    <>
      <Connection />
      <ProviderCards />
      <section className="card" aria-labelledby="activity-heading">
        <h2 id="activity-heading">Aktywność projektów</h2>
        {resource.state === 'loading' && <Loading label="Ładowanie projektów…" />}
        {resource.state === 'error' && <ErrorNotice message={resource.message} onRetry={reload} />}
        {resource.state === 'ready' && resource.data.length === 0 && (
          <Empty>
            <p>Nie ma jeszcze projektów.</p>
            <a href="#/projekty">Dodaj pierwszy projekt</a>
          </Empty>
        )}
        {resource.state === 'ready' && resource.data.length > 0 && (
          <table>
            <caption className="visually-hidden">Podsumowanie runów w projektach</caption>
            <thead>
              <tr><th scope="col">Projekt</th><th scope="col">Aktywne</th><th scope="col">Przerwane</th><th scope="col">Ostatni run</th></tr>
            </thead>
            <tbody>
              {resource.data.map(({ workspace, runs }) => (
                <tr key={workspace.id}>
                  <th scope="row"><a href={`#/projekty/${workspace.id}`}>{workspace.name}</a></th>
                  <td>{runs ? runs.filter((run) => isActive(run.status)).length : 'nieznane'}</td>
                  <td>{runs ? runs.filter((run) => run.status === 'interrupted').length : 'nieznane'}</td>
                  <td>{runs === null ? <StatusBadge status={undefined} /> : runs[0] ? <StatusBadge status={runs[0].status} /> : 'brak'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}

const registerErrors: Record<number, string> = {
  400: 'Podaj nazwę i bezwzględną ścieżkę do istniejącego katalogu lokalnego. Katalog główny dysku jest niedozwolony.',
  409: 'Ten katalog jest już zarejestrowany.',
};

export function Projects() {
  const { resource, reload } = useResource(() => api<Workspace[]>(WORKSPACES_PATH), 'projects');
  const [name, setName] = useState('');
  const [directory, setDirectory] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const errorId = useId();

  async function register(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const workspace = await api<Workspace>(WORKSPACES_PATH, { method: 'POST', body: JSON.stringify({ name, directory }) });
      setName('');
      setDirectory('');
      location.hash = `#/projekty/${workspace.id}`;
    } catch (caught) {
      setError(caught instanceof ApiError ? registerErrors[caught.status] ?? caught.message : 'Nieznany błąd.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <section className="card" aria-labelledby="register-heading">
        <h2 id="register-heading">Dodaj projekt</h2>
        <form onSubmit={register} noValidate>
          <label htmlFor={`${errorId}-name`}>Nazwa</label>
          <input id={`${errorId}-name`} value={name} onChange={(event) => setName(event.target.value)} required maxLength={100} autoComplete="off" />
          <label htmlFor={`${errorId}-directory`}>Katalog roboczy (ścieżka bezwzględna)</label>
          <input
            id={`${errorId}-directory`}
            value={directory}
            onChange={(event) => setDirectory(event.target.value)}
            required
            maxLength={4096}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
          />
          {error && <p id={errorId} className="field-error" role="alert">{error}</p>}
          <button type="submit" disabled={saving}>{saving ? 'Dodawanie…' : 'Dodaj projekt'}</button>
        </form>
      </section>
      <section className="card" aria-labelledby="projects-heading">
        <h2 id="projects-heading">Zarejestrowane projekty</h2>
        {resource.state === 'loading' && <Loading label="Ładowanie projektów…" />}
        {resource.state === 'error' && <ErrorNotice message={resource.message} onRetry={reload} />}
        {resource.state === 'ready' && resource.data.length === 0 && <Empty><p>Nie ma jeszcze projektów. Dodaj katalog powyżej.</p></Empty>}
        {resource.state === 'ready' && resource.data.length > 0 && (
          <ul className="list">
            {resource.data.map((workspace) => (
              <li key={workspace.id}>
                <a href={`#/projekty/${workspace.id}`}>{workspace.name}</a>
                <code>{workspace.directory}</code>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

export function Project({ workspaceId }: { workspaceId: string }) {
  const projects = useResource(() => api<Workspace[]>(WORKSPACES_PATH), 'projects');
  const runs = useResource(() => listRuns(workspaceId), `runs-${workspaceId}`, anyActive);
  const providers = useResource(loadProviders, 'providers');
  const [prompt, setPrompt] = useState('');
  const [provider, setProvider] = useState<ProviderId>('demo');
  const [model, setModel] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const promptId = useId();
  const providerId = useId();
  const modelId = useId();
  const status = providers.resource.state === 'ready' && provider !== 'demo'
    ? providers.resource.data.find((candidate) => candidate.id === provider)
    : undefined;
  const models = status?.models ?? [];
  // Codex and Claude Code may run on their default model (empty value); Ollama needs an installed model.
  const allowDefault = provider === 'codex' || provider === 'claude';
  const selectedModel = models.some((candidate) => candidate.name === model) ? model : allowDefault ? '' : models[0]?.name ?? '';
  const ready = status?.state === 'available' && (allowDefault || models.length > 0);
  const providerName = provider === 'codex' ? 'Codex' : provider === 'claude' ? 'Claude Code' : 'Ollama';

  const workspace = projects.resource.state === 'ready'
    ? projects.resource.data.find((candidate) => candidate.id === workspaceId)
    : undefined;

  async function start(event: FormEvent) {
    event.preventDefault();
    if (!prompt.trim()) {
      setError('Wpisz treść zadania.');
      return;
    }
    if (provider !== 'demo' && !(ready && (allowDefault || selectedModel))) {
      setError(`${providerName} nie jest gotowy. Sprawdź kartę providera w Przeglądzie.`);
      return;
    }
    setStarting(true);
    setError(null);
    try {
      const run = await api<Run>(RUNS_PATH, {
        method: 'POST',
        headers: { 'idempotency-key': crypto.randomUUID() },
        body: JSON.stringify(provider === 'demo'
          ? { workspaceId, prompt }
          : { workspaceId, prompt, provider, ...(selectedModel ? { model: selectedModel } : {}) }),
      });
      setPrompt('');
      location.hash = `#/runy/${run.id}`;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Nieznany błąd.');
    } finally {
      setStarting(false);
    }
  }

  if (projects.resource.state === 'loading') return <Loading label="Ładowanie projektu…" />;
  if (projects.resource.state === 'error') return <ErrorNotice message={projects.resource.message} onRetry={projects.reload} />;
  if (!workspace) return <Empty><p>Nie znaleziono projektu.</p><a href="#/projekty">Wróć do projektów</a></Empty>;

  return (
    <>
      <section className="card" aria-labelledby="project-heading">
        <h2 id="project-heading">{workspace.name}</h2>
        <p><code>{workspace.directory}</code></p>
      </section>
      <section className="card" aria-labelledby="start-heading">
        <h2 id="start-heading">Nowe uruchomienie</h2>
        <form onSubmit={start} noValidate>
          <label htmlFor={providerId}>Provider</label>
          <select id={providerId} value={provider} onChange={(event) => setProvider(event.target.value as ProviderId)}>
            <option value="demo">Demo · provider testowy</option>
            <option value="ollama">Ollama (lokalnie)</option>
            <option value="codex">Codex · tylko odczyt projektu</option>
            <option value="claude">Claude Code · tylko odczyt projektu</option>
          </select>
          {provider === 'demo' && (
            <p className="demo-banner" role="note">
              <strong>Tryb demonstracyjny.</strong> Provider testowy symuluje przebieg bez modelu, narzędzi i połączeń sieciowych.
            </p>
          )}
          {provider === 'codex' && (
            <p className="muted" role="note">
              Codex pracuje w katalogu projektu w sandboxie tylko do odczytu. Nie zmienia plików, nie prosi o zgody
              i nie używa wtyczek, MCP ani wyszukiwania w sieci.
            </p>
          )}
          {provider === 'claude' && (
            <p className="muted" role="note">
              Claude Code czyta pliki projektu (Read, Grep, Glob) bez poleceń, zapisu, MCP, wtyczek i hooków.{' '}
              {status?.mode === 'Subskrypcja Claude'
                ? 'Działa na Twojej subskrypcji Claude, w którą logujesz się sam w Claude Code, i zużywa jej limit.'
                : 'Rozlicza się z klucza API, a każdy run ma limit kosztu podany na karcie providera.'}
            </p>
          )}
          {provider !== 'demo' && (
            <>
              <label htmlFor={modelId}>Model</label>
              <select id={modelId} value={selectedModel} onChange={(event) => setModel(event.target.value)} disabled={!ready}>
                {allowDefault && <option value="">Domyślny model {providerName}</option>}
                {models.map((candidate) => <option key={candidate.name} value={candidate.name}>{candidate.name}</option>)}
              </select>
              {providers.resource.state === 'loading' && <p className="muted" role="status">Sprawdzanie {providerName}…</p>}
              {providers.resource.state === 'error' && <ErrorNotice message={providers.resource.message} onRetry={providers.reload} />}
              {status && !ready && (
                <div className="notice notice-warning" role="status">
                  <p>{status.detail}</p>
                  <button type="button" onClick={providers.reload}>Sprawdź ponownie</button>
                </div>
              )}
            </>
          )}
          <label htmlFor={promptId}>Zadanie</label>
          <textarea id={promptId} value={prompt} onChange={(event) => setPrompt(event.target.value)} maxLength={2000} rows={3} />
          {error && <p className="field-error" role="alert">{error}</p>}
          {/* Wait for the provider check: submitting before it ends would report a ready provider as unavailable. */}
          <button type="submit" disabled={starting || (provider !== 'demo' && providers.resource.state === 'loading')}>
            {starting ? 'Uruchamianie…' : 'Uruchom'}
          </button>
        </form>
      </section>
      <section className="card" aria-labelledby="runs-heading">
        <h2 id="runs-heading">Uruchomienia</h2>
        {runs.resource.state === 'loading' && <Loading label="Ładowanie uruchomień…" />}
        {runs.resource.state === 'error' && <ErrorNotice message={runs.resource.message} onRetry={runs.reload} />}
        {runs.resource.state === 'ready' && runs.resource.data.length === 0 && <Empty><p>Ten projekt nie ma jeszcze uruchomień.</p></Empty>}
        {runs.resource.state === 'ready' && runs.resource.data.length > 0 && (
          <ul className="list">
            {runs.resource.data.map((run) => (
              <li key={run.id}>
                <a href={`#/runy/${run.id}`}>Run {run.id.slice(0, 8)}</a>
                <StatusBadge status={run.status} />
                <ProviderBadge provider={run.provider} model={run.model} />
                <span className="muted">{formatTime(run.createdAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

type StreamState = 'connecting' | 'open' | 'reconnecting' | 'closed' | 'failed';

export function RunDetails({ runId }: { runId: string }) {
  const { resource, reload } = useResource(() => api<Run>(runPath(runId)), `run-${runId}`);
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
        if (isKnownStatus(event.kind) && !isActive(event.kind)) setStream('closed');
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

  useEffect(() => {
    if (stream === 'closed') reload();
  }, [stream, reload]);

  if (resource.state === 'loading') return <Loading label="Ładowanie uruchomienia…" />;
  if (resource.state === 'error') return <ErrorNotice message={resource.message} onRetry={reload} />;

  const run = resource.data;
  const lastStatus = [...events].reverse().find((event) => event.kind !== 'log' && event.kind !== 'output')?.kind;
  const answer = events.filter((event) => event.kind === 'output').map((event) => event.message).join('');
  const timeline = events.filter((event) => event.kind !== 'output');
  const status = lastStatus ?? run.status;
  const streamText: Record<StreamState, string> = {
    connecting: 'Łączenie ze strumieniem zdarzeń…',
    open: 'Strumień zdarzeń na żywo',
    reconnecting: 'Utracono połączenie. Ponowne łączenie, znane zdarzenia pozostają…',
    closed: 'Run zakończony. Historia jest kompletna.',
    failed: 'Strumień zdarzeń jest niedostępny. Stan może być nieaktualny.',
  };

  return (
    <>
      <section className="card" aria-labelledby="run-heading">
        <h2 id="run-heading">Run {run.id.slice(0, 8)}</h2>
        <dl className="facts">
          <dt>Status</dt><dd><StatusBadge status={status} /></dd>
          <dt>Provider</dt><dd><ProviderBadge provider={run.provider} model={run.model} /></dd>
          <dt>Utworzono</dt><dd>{formatTime(run.createdAt)}</dd>
          <dt>Identyfikator</dt><dd><code>{run.id}</code></dd>
          <dt>Projekt</dt><dd><a href={`#/projekty/${run.workspaceId}`}>Otwórz projekt</a></dd>
          <UsageFacts run={run} />
        </dl>
        {status === 'interrupted' && (
          <p className="notice notice-warning">Run został przerwany bez potwierdzenia skutku. Nie jest ponawiany automatycznie.</p>
        )}
      </section>
      {run.provider !== 'demo' && (
        <section className="card" aria-labelledby="answer-heading">
          <h2 id="answer-heading">Odpowiedź modelu</h2>
          {answer ? <div className="answer">{answer}</div> : <Empty><p>Model nie zwrócił jeszcze treści.</p></Empty>}
        </section>
      )}
      <section className="card" aria-labelledby="events-heading">
        <h2 id="events-heading">Zdarzenia</h2>
        <p role="status" className="muted">{streamText[stream]}</p>
        {stream === 'failed' && <button type="button" onClick={() => setAttempt((value) => value + 1)}>Połącz ponownie</button>}
        {timeline.length === 0 && stream !== 'failed' && <Empty><p>Brak zdarzeń do wyświetlenia.</p></Empty>}
        {timeline.length > 0 && (
          <ol className="events" aria-label="Oś zdarzeń">
            {timeline.map((event) => (
              <li key={event.id}>
                <time dateTime={event.at}>{formatTime(event.at)}</time>
                {event.kind === 'log' ? <span className="kind">log</span> : <StatusBadge status={event.kind} />}
                <span>{event.message}</span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </>
  );
}
