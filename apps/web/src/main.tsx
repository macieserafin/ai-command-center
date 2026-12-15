import { HEALTH_PATH, isControlPlaneHealth } from '@aicc/contracts';
import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AGENT_NAMES, useChanges, useProviders } from './agents';
import { chatName, ChatList, ChatView, listConversations, NewChat, startChat } from './chat';
import { AddProjectDialog, Home, loadWorkspaces, openAddProject, ProjectView } from './projects';
import type { ProjectTab } from './projects';
import { useResource } from './resource';
import { Settings } from './settings';
import { Uncensored } from './uncensored';
import { RunDetails } from './tasks';
import { PageTitle } from './title';
import './style.css';

type Route =
  | { view: 'home' }
  | { view: 'project'; id: string; tab: ProjectTab }
  | { view: 'run'; id: string }
  | { view: 'chat'; id: string }
  | { view: 'settings' }
  | { view: 'uncensored' }
  | { view: 'missing' };

const id = '([a-f0-9-]{36})';

function parse(hash: string): Route {
  const path = hash.replace(/^#/, '') || '/';
  if (path === '/' || path === '/projekty') return { view: 'home' };
  if (path === '/ustawienia') return { view: 'settings' };
  if (path === '/uncensored') return { view: 'uncensored' };
  const project = path.match(new RegExp(`^/projekty/${id}(/zadania|/czaty|/pliki|/zmiany)?$`, 'i'));
  if (project) return { view: 'project', id: project[1], tab: (project[2]?.slice(1).toLowerCase() || 'czaty') as ProjectTab };
  const chat = path.match(new RegExp(`^/czaty/${id}$`, 'i'));
  if (chat) return { view: 'chat', id: chat[1] };
  const run = path.match(new RegExp(`^/runy/${id}$`, 'i'));
  if (run) return { view: 'run', id: run[1] };
  return { view: 'missing' };
}

const titles: Record<Route['view'], string> = {
  home: 'Start',
  project: 'Projekt',
  run: 'Uruchomienie',
  chat: 'Czat',
  settings: 'Ustawienia',
  uncensored: 'Uncensored',
  missing: 'Nie znaleziono strony',
};

function useRoute(): Route {
  const [route, setRoute] = useState(() => parse(location.hash));
  useEffect(() => {
    const update = () => setRoute(parse(location.hash));
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  return route;
}

function useServer(): 'checking' | 'online' | 'unavailable' {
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
  return state;
}

function Sidebar({ route }: { route: Route }) {
  const projects = useResource(loadWorkspaces, 'sidebar-projects');
  useChanges(projects.reload);
  const chats = useResource(() => listConversations(), 'sidebar-chats');
  useChanges(chats.reload);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const chatList = chats.resource.state === 'ready' ? chats.resource.data : [];
  const currentChat = route.view === 'chat' ? chatList.find((chat) => chat.id === route.id) : undefined;
  const currentProject = route.view === 'project' ? route.id : currentChat?.workspaceId;

  function newChat() {
    const workspaces = projects.resource.state === 'ready' ? projects.resource.data : [];
    const target = currentProject ?? chatList[0]?.workspaceId ?? workspaces[0]?.id;
    if (!target) openAddProject();
    else void startChat(target).catch(() => undefined);
  }

  const providers = useProviders();
  const server = useServer();
  const serverText = { checking: 'Sprawdzanie serwera…', online: 'Połączono z lokalnym serwerem', unavailable: 'Lokalny serwer jest niedostępny' }[server];

  return (
    <header className="sidebar">
      <a className="brand nav-item" href="#/" aria-current={route.view === 'home' ? 'page' : undefined}>
        <span className="brand-mark" aria-hidden="true">AI</span>
        <span className="label">AI Command Center</span>
      </a>
      <button type="button" className="nav-item new-chat-button" onClick={newChat}>
        <span className="nav-icon" aria-hidden="true">✎</span><span className="label">Nowy czat</span>
      </button>
      <nav aria-label="Główna nawigacja">
        <p className="nav-section">
          <span>Projekty</span>
          <button type="button" className="icon-button" onClick={openAddProject} aria-label="Dodaj projekt">+</button>
        </p>
        <ul className="tree">
          {projects.resource.state === 'ready' && projects.resource.data.length === 0 && (
            <li><button type="button" className="nav-item" onClick={openAddProject}><span className="nav-icon">+</span><span className="label">Dodaj pierwszy projekt</span></button></li>
          )}
          {projects.resource.state === 'ready' && projects.resource.data.map((workspace) => {
            const own = chatList.filter((chat) => chat.workspaceId === workspace.id);
            const open = expanded[workspace.id] ?? (workspace.id === currentProject || own.length > 0);
            return (
              <li key={workspace.id}>
                <span className="tree-row">
                  <button
                    type="button"
                    className="icon-button twisty"
                    aria-expanded={open}
                    aria-label={`${open ? 'Zwiń' : 'Rozwiń'} czaty projektu ${workspace.name}`}
                    onClick={() => setExpanded((current) => ({ ...current, [workspace.id]: !open }))}
                  >{open ? '▾' : '▸'}</button>
                  <a
                    className="nav-item"
                    href={`#/projekty/${workspace.id}`}
                    aria-current={route.view === 'project' && route.id === workspace.id ? 'page' : undefined}
                  >
                    <span className="label">{workspace.name}</span>
                  </a>
                </span>
                {open && (
                  <ul className="tree" aria-label={`Czaty projektu ${workspace.name}`}>
                    {own.slice(0, 8).map((chat) => (
                      <li key={chat.id}>
                        <a className="nav-item" href={`#/czaty/${chat.id}`} aria-current={route.view === 'chat' && route.id === chat.id ? 'page' : undefined}>
                          <span className="label">{chatName(chat)}</span>
                        </a>
                      </li>
                    ))}
                    {own.length > 8 && <li><a className="nav-item small" href={`#/projekty/${workspace.id}`}><span className="label">Wszystkie czaty ({own.length})</span></a></li>}
                    {own.length === 0 && (
                      <li><button type="button" className="nav-item" onClick={() => void startChat(workspace.id).catch(() => undefined)}><span className="label">+ Nowy czat</span></button></li>
                    )}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      </nav>
      <div className="sidebar-footer">
        <p className="agents" aria-label="Stan agentów">
          {providers.resource.state === 'ready' && providers.resource.data.filter((provider) => !provider.demo).map((provider) => (
            <span key={provider.id} className="agent-dot" title={provider.detail}>
              <span className={`dot dot-${provider.state}`} aria-hidden="true" />
              {AGENT_NAMES[provider.id]}
              <span className="visually-hidden">: {provider.state === 'available' ? 'dostępny' : 'niedostępny'}</span>
            </span>
          ))}
        </p>
        <p className="agents" role="status">
          <span className="agent-dot"><span className={`dot ${server === 'online' ? 'dot-available' : server === 'unavailable' ? 'dot-error' : ''}`} aria-hidden="true" />{serverText}</span>
        </p>
        <a className="nav-item" href="#/uncensored" aria-current={route.view === 'uncensored' ? 'page' : undefined}>
          <span className="nav-icon" aria-hidden="true">◆</span><span className="label">Uncensored</span>
        </a>
        <a className="nav-item" href="#/ustawienia" aria-current={route.view === 'settings' ? 'page' : undefined}>
          <span className="nav-icon" aria-hidden="true">⚙</span><span className="label">Ustawienia</span>
        </a>
      </div>
    </header>
  );
}

function App() {
  const route = useRoute();
  const heading = useRef<HTMLHeadingElement>(null);
  const first = useRef(true);
  const [custom, setCustom] = useState<string | null>(null);
  const title = custom ?? titles[route.view];

  useEffect(() => {
    if (first.current) first.current = false;
    else heading.current?.focus();
  }, [route]);
  useEffect(() => {
    document.title = `${title} · AI Command Center`;
  }, [title]);

  return (
    <div className="shell">
      <a className="skip-link" href="#content" onClick={(event) => {
        event.preventDefault();
        heading.current?.focus();
      }}>Przejdź do treści</a>
      <Sidebar route={route} />
      <PageTitle.Provider value={setCustom}>
      <main id="content">
        <div className={route.view === 'chat' ? 'page page-chat' : 'page'}>
          <h1 ref={heading} tabIndex={-1} className={route.view === 'home' ? 'visually-hidden' : undefined}>{title}</h1>
          {route.view === 'home' && <Home><NewChat /></Home>}
          {route.view === 'project' && (
            <ProjectView key={route.id} workspaceId={route.id} tab={route.tab} chats={(workspace) => <ChatList workspace={workspace} />} />
          )}
          {route.view === 'chat' && <ChatView key={route.id} conversationId={route.id} />}
          {route.view === 'run' && <RunDetails key={route.id} runId={route.id} />}
          {route.view === 'settings' && <Settings />}
          {route.view === 'uncensored' && <Uncensored />}
          {route.view === 'missing' && <p><a href="#/">Wróć do startu</a></p>}
        </div>
      </main>
      </PageTitle.Provider>
      <AddProjectDialog />
    </div>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing application root');
createRoot(root).render(<App />);
