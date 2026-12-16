import { Changes, Files, useProjectChanges } from './project-files';
import { TerminalButton } from './terminal';
import { WORKSPACES_PATH } from '@aicc/contracts';
import type { Run, Workspace } from '@aicc/contracts';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { AGENT_NAMES, notifyChange, useChanges, useProviders } from './agents';
import { api, ApiError } from './api';
import { Empty, ErrorNotice, Loading, useResource } from './resource';
import { isActive, StatusBadge } from './status';
import { listRuns, pollMs, Tasks } from './tasks';
import { usePageTitle } from './title';

export function loadWorkspaces() {
  return api<Workspace[]>(WORKSPACES_PATH);
}

/** Opens the "add project" dialog from anywhere in the app. */
export function openAddProject(): void {
  window.dispatchEvent(new Event('aicc:add-project'));
}

const registerErrors: Record<number, string> = {
  400: 'Podaj nazwę i bezwzględną ścieżkę do istniejącego katalogu lokalnego. Katalog główny dysku jest niedozwolony.',
  409: 'Ten katalog jest już zarejestrowany.',
};

export function AddProjectDialog() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState('');
  const [directory, setDirectory] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const id = useId();

  useEffect(() => {
    const open = () => {
      setError(null);
      dialog.current?.showModal();
    };
    window.addEventListener('aicc:add-project', open);
    return () => window.removeEventListener('aicc:add-project', open);
  }, []);

  async function register(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const workspace = await api<Workspace>(WORKSPACES_PATH, { method: 'POST', body: JSON.stringify({ name, directory }) });
      setName('');
      setDirectory('');
      dialog.current?.close();
      notifyChange();
      location.hash = `#/projekty/${workspace.id}`;
    } catch (caught) {
      setError(caught instanceof ApiError ? registerErrors[caught.status] ?? caught.message : 'Nieznany błąd.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog ref={dialog} aria-labelledby={`${id}-title`}>
      <form onSubmit={register} noValidate>
        <h2 id={`${id}-title`}>Dodaj projekt</h2>
        <p className="muted small">Projekt to katalog na tym komputerze. Agenci czytają w nim pliki w profilu tylko do odczytu.</p>
        <div className="field">
          <label htmlFor={`${id}-name`}>Nazwa</label>
          <input id={`${id}-name`} value={name} onChange={(event) => setName(event.target.value)} required maxLength={100} autoComplete="off" />
        </div>
        <div className="field">
          <label htmlFor={`${id}-directory`}>Katalog roboczy (ścieżka bezwzględna)</label>
          <input
            id={`${id}-directory`}
            value={directory}
            onChange={(event) => setDirectory(event.target.value)}
            required
            maxLength={4096}
            spellCheck={false}
            autoComplete="off"
            placeholder="np. C:\Users\ja\projekty\app albo /Users/ja/app"
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${id}-error` : undefined}
          />
        </div>
        {error && <p id={`${id}-error`} className="field-error" role="alert">{error}</p>}
        <div className="actions">
          <button type="button" className="ghost" onClick={() => dialog.current?.close()}>Anuluj</button>
          <button type="submit" className="primary" disabled={saving}>{saving ? 'Dodawanie…' : 'Dodaj projekt'}</button>
        </div>
      </form>
    </dialog>
  );
}

interface ProjectSummary {
  workspace: Workspace;
  runs: Run[] | null;
}

async function loadSummaries(): Promise<ProjectSummary[]> {
  const workspaces = await loadWorkspaces();
  return Promise.all(workspaces.map(async (workspace) => ({ workspace, runs: await listRuns(workspace.id).catch(() => null) })));
}

/** Start page: projects at a glance and which agents are ready. */
export function Home({ children }: { children?: ReactNode }) {
  const { resource, reload } = useResource(loadSummaries, 'home', (projects) =>
    projects.some((project) => project.runs?.some((run) => isActive(run.status))) ? pollMs : null);
  useChanges(reload);
  const providers = useProviders();
  const ready = providers.resource.state === 'ready'
    ? providers.resource.data.filter((provider) => !provider.demo && provider.state === 'available').map((provider) => AGENT_NAMES[provider.id])
    : [];

  return (
    <>
      <div className="hero">
        <p className="hero-title">Nad czym dziś pracujemy?</p>
        <p className="muted">
          {providers.resource.state !== 'ready' ? 'Sprawdzanie agentów…'
            : ready.length > 0 ? `Gotowi agenci: ${ready.join(', ')}` : <>Żaden agent nie jest podłączony. <a href="#/ustawienia">Jak podłączyć</a></>}
        </p>
      </div>
      {children}
      <section aria-labelledby="projects-heading" className="stack">
        <div className="card-head">
          <h2 id="projects-heading">Projekty</h2>
          <button type="button" onClick={openAddProject}>+ Dodaj projekt</button>
        </div>
        {resource.state === 'loading' && <Loading label="Ładowanie projektów…" />}
        {resource.state === 'error' && <ErrorNotice message={resource.message} onRetry={reload} />}
        {resource.state === 'ready' && resource.data.length === 0 && (
          <Empty>
            <p>Nie ma jeszcze projektów. Dodaj katalog, w którym agenci mają pracować.</p>
            <button type="button" className="primary" onClick={openAddProject}>Dodaj pierwszy projekt</button>
          </Empty>
        )}
        {resource.state === 'ready' && resource.data.length > 0 && (
          <ul className="rows" aria-label="Lista projektów">
            {resource.data.map(({ workspace, runs }) => (
              <li key={workspace.id} aria-label={workspace.name}>
                <span className="grow">
                  <a className="title" href={`#/projekty/${workspace.id}`}>{workspace.name}</a>
                  <code className="muted small">{workspace.directory}</code>
                </span>
                <span className="muted small">{runs ? `${runs.filter((run) => isActive(run.status)).length} aktywnych` : 'aktywne: nieznane'}</span>
                {runs === null ? <StatusBadge status={undefined} /> : runs[0] ? <StatusBadge status={runs[0].status} /> : <span className="muted small">brak zadań</span>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

export type ProjectTab = 'czaty' | 'zadania' | 'pliki' | 'zmiany';

export function ProjectView({ workspaceId, tab, chats }: { workspaceId: string; tab: ProjectTab; chats?: (workspace: Workspace) => ReactNode }) {
  const { resource, reload } = useResource(loadWorkspaces, 'projects');
  const workspace = resource.state === 'ready' ? resource.data.find((candidate) => candidate.id === workspaceId) : undefined;
  const changes = useProjectChanges(workspaceId, tab === 'zmiany' && workspace !== undefined);
  const changeCount = tab === 'zmiany' && changes.resource.state === 'ready' && changes.resource.data.git ? ` (${changes.resource.data.files.length})` : '';
  usePageTitle(workspace?.name ?? null);
  if (resource.state === 'loading') return <Loading label="Ładowanie projektu…" />;
  if (resource.state === 'error') return <ErrorNotice message={resource.message} onRetry={reload} />;
  if (!workspace) return <Empty><p>Nie znaleziono projektu.</p><a href="#/">Wróć do startu</a></Empty>;
  const current = !chats && tab === 'czaty' ? 'zadania' : tab;

  return (
    <>
      <p className="project-head"><code className="muted small">{workspace.directory}</code> <TerminalButton workspaceId={workspace.id} className="ghost small" /></p>
      <nav className="tabs" aria-label="Widoki projektu">
        {chats && <a href={`#/projekty/${workspace.id}`} aria-current={current === 'czaty' ? 'page' : undefined}>Czaty</a>}
        <a href={`#/projekty/${workspace.id}/zadania`} aria-current={current === 'zadania' ? 'page' : undefined}>Zadania</a>
        <a href={`#/projekty/${workspace.id}/pliki`} aria-current={current === 'pliki' ? 'page' : undefined}>Pliki</a>
        <a href={`#/projekty/${workspace.id}/zmiany`} aria-current={current === 'zmiany' ? 'page' : undefined}>Zmiany{changeCount}</a>
      </nav>
      {current === 'czaty' && chats ? chats(workspace)
        : current === 'pliki' ? <Files workspace={workspace} />
          : current === 'zmiany' ? <Changes changes={changes} />
            : <Tasks workspace={workspace} />}
    </>
  );
}
