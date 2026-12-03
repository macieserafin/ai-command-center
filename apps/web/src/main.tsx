import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Overview, Project, Projects, RunDetails } from './views';
import './style.css';

type Route =
  | { view: 'overview' }
  | { view: 'projects' }
  | { view: 'project'; id: string }
  | { view: 'run'; id: string }
  | { view: 'missing' };

const id = '([a-f0-9-]{36})';

function parse(hash: string): Route {
  const path = hash.replace(/^#/, '') || '/';
  if (path === '/') return { view: 'overview' };
  if (path === '/projekty') return { view: 'projects' };
  const project = path.match(new RegExp(`^/projekty/${id}$`, 'i'));
  if (project) return { view: 'project', id: project[1] };
  const run = path.match(new RegExp(`^/runy/${id}$`, 'i'));
  if (run) return { view: 'run', id: run[1] };
  return { view: 'missing' };
}

const titles: Record<Route['view'], string> = {
  overview: 'Przegląd',
  projects: 'Projekty',
  project: 'Projekt',
  run: 'Uruchomienie',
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

function App() {
  const route = useRoute();
  const heading = useRef<HTMLHeadingElement>(null);
  const first = useRef(true);
  const section = route.view === 'overview' ? 'overview' : 'projects';

  useEffect(() => {
    document.title = `${titles[route.view]} · AI Command Center`;
    if (first.current) first.current = false;
    else heading.current?.focus();
  }, [route]);

  return (
    <div className="shell">
      <a className="skip-link" href="#content" onClick={(event) => {
        event.preventDefault();
        heading.current?.focus();
      }}>Przejdź do treści</a>
      <header className="sidebar">
        <p className="brand">AI Command Center</p>
        <nav aria-label="Główna nawigacja">
          <ul>
            <li><a href="#/" aria-current={section === 'overview' ? 'page' : undefined}>Przegląd</a></li>
            <li><a href="#/projekty" aria-current={section === 'projects' ? 'page' : undefined}>Projekty</a></li>
          </ul>
        </nav>
      </header>
      <main id="content">
        <p className="demo-banner" role="note">
          <strong>Tryb demonstracyjny.</strong> Zadania wykonuje provider testowy. Nie są używane modele, narzędzia ani połączenia z usługami providerów.
        </p>
        <h1 ref={heading} tabIndex={-1}>{titles[route.view]}</h1>
        {route.view === 'overview' && <Overview />}
        {route.view === 'projects' && <Projects />}
        {route.view === 'project' && <Project key={route.id} workspaceId={route.id} />}
        {route.view === 'run' && <RunDetails key={route.id} runId={route.id} />}
        {route.view === 'missing' && <p><a href="#/">Wróć do przeglądu</a></p>}
      </main>
    </div>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing application root');
createRoot(root).render(<App />);
