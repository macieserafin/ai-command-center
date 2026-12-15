import { SETTINGS_PATH } from '@aicc/contracts';
import type { AppSettings, ProviderId, ProviderStatus } from '@aicc/contracts';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useProviders } from './agents';
import { api } from './api';
import { stateText } from './providers';
import { Empty, ErrorNotice, Loading, useResource } from './resource';
import { formatTime } from './status';

export function Command({ children }: { children: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="command">
      <code>{children}</code>
      <button
        type="button"
        className="icon-button small"
        aria-label={`Kopiuj: ${children}`}
        onClick={() => {
          void navigator.clipboard?.writeText(children).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }, () => undefined);
        }}
      >
        {copied ? 'Skopiowano' : 'Kopiuj'}
      </button>
    </span>
  );
}

/** How to connect each agent. AICC never signs in for the owner and never sees credentials. */
const guides: Partial<Record<ProviderId, { title: string; steps: ReactNode[] }>> = {
  ollama: {
    title: 'Jak podłączyć Ollama',
    steps: [
      <>Zainstaluj Ollama ze strony <a href="https://ollama.com/download" target="_blank" rel="noreferrer">ollama.com/download</a> i uruchom aplikację (albo <Command>ollama serve</Command>).</>,
      <>Pobierz model, np. <Command>ollama pull llama3.2</Command></>,
      <>Inny adres serwera ustawisz zmienną <code>AICC_OLLAMA_HOST</code> (tylko adres lokalny, np. <code>http://127.0.0.1:11434</code>).</>,
    ],
  },
  codex: {
    title: 'Jak podłączyć Codex',
    steps: [
      <>Zainstaluj Codex CLI: <Command>npm install -g @openai/codex</Command> albo aplikację ChatGPT z Codex.</>,
      <>Zaloguj się sam kontem ChatGPT: <Command>codex login</Command> AICC nie obsługuje logowania.</>,
      <>Jeśli AICC nie znajduje Codex, ustaw <code>AICC_CODEX_PATH</code> na bezwzględną ścieżkę do pliku.</>,
    ],
  },
  claude: {
    title: 'Jak podłączyć Claude Code',
    steps: [
      <>Zainstaluj Claude Code według <a href="https://code.claude.com/docs/en/setup" target="_blank" rel="noreferrer">instrukcji Anthropic</a>.</>,
      <>Zaloguj się sam subskrypcją Claude: <Command>claude auth login</Command> AICC nie widzi danych logowania; runy zużywają limit subskrypcji.</>,
      <>Zamiast subskrypcji możesz użyć klucza: <code>ANTHROPIC_API_KEY</code> oraz <code>AICC_CLAUDE_AUTH=api-key</code>. Limit kosztu runu: <code>AICC_CLAUDE_MAX_BUDGET_USD</code>.</>,
      <>Jeśli AICC nie znajduje CLI, ustaw <code>AICC_CLAUDE_PATH</code>.</>,
    ],
  },
};

function ProviderCard({ provider }: { provider: ProviderStatus }) {
  const guide = guides[provider.id];
  return (
    <li className="provider" aria-label={provider.name}>
      <p className="provider-name">
        <strong>{provider.name}</strong>
        {provider.demo && <span className="tag tag-demo">Demo</span>}
        <span className={`status provider-${provider.state}`}>{stateText[provider.state] ?? 'Nieznany'}</span>
      </p>
      {(provider.mode || provider.profile) && (
        <p className="muted small">
          {[provider.mode && `Tryb: ${provider.mode}`, provider.profile && `Profil: ${provider.profile}`].filter(Boolean).join(' · ')}
        </p>
      )}
      <p>{provider.detail}</p>
      {provider.models.length > 0 && <p className="muted small">Modele: {provider.models.map((model) => model.name).join(', ')}</p>}
      <p className="muted small">{provider.version ? `Wersja ${provider.version} · ` : ''}Sprawdzono {formatTime(provider.checkedAt)}</p>
      {guide && (
        <details open={provider.state !== 'available'}>
          <summary>{guide.title}</summary>
          <ol className="steps">{guide.steps.map((step, index) => <li key={index}>{step}</li>)}</ol>
        </details>
      )}
    </li>
  );
}

export function Connections() {
  const { resource, reload } = useProviders();
  return (
    <section className="card" aria-labelledby="providers-heading">
      <div className="card-head">
        <h2 id="providers-heading">Połączenia z agentami</h2>
        <button type="button" onClick={reload}>Sprawdź ponownie</button>
      </div>
      <p className="muted small">
        AICC uruchamia agentów zainstalowanych na tym komputerze. Logujesz się sam w każdym narzędziu; AICC nie obsługuje logowania i nie widzi danych logowania.
      </p>
      {resource.state === 'loading' && <Loading label="Sprawdzanie agentów…" />}
      {resource.state === 'error' && <ErrorNotice message={resource.message} onRetry={reload} />}
      {resource.state === 'ready' && resource.data.length === 0 && <Empty><p>Brak skonfigurowanych agentów.</p></Empty>}
      {resource.state === 'ready' && resource.data.length > 0 && (
        <ul className="providers">
          {[...resource.data].sort((a, b) => Number(a.demo) - Number(b.demo)).map((provider) => <ProviderCard key={provider.id} provider={provider} />)}
        </ul>
      )}
    </section>
  );
}

export function minutes(ms: number): string {
  return `${Math.round(ms / 60_000)} min`;
}

function Configuration() {
  const { resource, reload } = useResource(() => api<AppSettings>(SETTINGS_PATH), 'settings');
  return (
    <section className="card" aria-labelledby="config-heading">
      <h2 id="config-heading">Konfiguracja</h2>
      <p className="muted small">Wartości ustawiasz zmiennymi środowiskowymi przed uruchomieniem AICC. Zmiana wymaga ponownego uruchomienia serwera.</p>
      {resource.state === 'loading' && <Loading label="Ładowanie konfiguracji…" />}
      {resource.state === 'error' && <ErrorNotice message={resource.message} onRetry={reload} />}
      {resource.state === 'ready' && (
        <table className="config">
          <caption className="visually-hidden">Bieżąca konfiguracja AICC</caption>
          <thead><tr><th scope="col">Ustawienie</th><th scope="col">Wartość</th><th scope="col">Zmienna</th></tr></thead>
          <tbody>
            <tr><th scope="row">Baza danych</th><td><code>{resource.data.databaseFile}</code></td><td><code>AICC_DATA_DIR</code></td></tr>
            <tr><th scope="row">Adres Ollama</th><td><code>{resource.data.ollamaHost}</code></td><td><code>AICC_OLLAMA_HOST</code></td></tr>
            <tr><th scope="row">Codex</th><td>{resource.data.codexPath ? <code>{resource.data.codexPath}</code> : 'nie znaleziono'}</td><td><code>AICC_CODEX_PATH</code></td></tr>
            <tr><th scope="row">Claude Code</th><td>{resource.data.claudePath ? <code>{resource.data.claudePath}</code> : 'nie znaleziono'}</td><td><code>AICC_CLAUDE_PATH</code></td></tr>
            <tr>
              <th scope="row">Tryb Claude Code</th>
              <td>{resource.data.claudeAuth ?? 'automatyczny (subskrypcja, gdy zalogowany)'}</td>
              <td><code>AICC_CLAUDE_AUTH</code></td>
            </tr>
            <tr><th scope="row">Limit kosztu runu Claude</th><td>{resource.data.claudeBudgetUsd} USD (estymacja)</td><td><code>AICC_CLAUDE_MAX_BUDGET_USD</code></td></tr>
            <tr>
              <th scope="row">Limity czasu</th>
              <td>Ollama {minutes(resource.data.timeoutsMs.ollama)} · Codex {minutes(resource.data.timeoutsMs.codex)} · Claude {minutes(resource.data.timeoutsMs.claude)}</td>
              <td><code>AICC_*_TIMEOUT_MS</code></td>
            </tr>
            <tr>
              <th scope="row">Równoległe runy</th>
              <td>Ollama {resource.data.parallel.ollama} · Codex {resource.data.parallel.codex} · Claude {resource.data.parallel.claude} · nadmiar czeka w kolejce</td>
              <td><code>AICC_*_PARALLEL</code></td>
            </tr>
          </tbody>
        </table>
      )}
    </section>
  );
}

export function Settings() {
  return (
    <>
      <Connections />
      <Configuration />
      <section className="card" aria-labelledby="about-heading">
        <h2 id="about-heading">O AICC</h2>
        <p className="muted small">
          AI Command Center działa lokalnie, na Twój własny użytek. Serwer słucha tylko na tym komputerze, a agenci pracują w profilu tylko do odczytu katalogu projektu.
        </p>
      </section>
    </>
  );
}
