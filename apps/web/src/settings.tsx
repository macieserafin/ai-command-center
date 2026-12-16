import { SETTINGS_PATH } from '@aicc/contracts';
import type { AppSettings, ProviderStatus, SetupState } from '@aicc/contracts';
import { useState } from 'react';
import { useProviders } from './agents';
import { api } from './api';
import { stateText } from './providers';
import { Empty, ErrorNotice, Loading, useResource } from './resource';
import { GUIDES, SetupCard, SetupSteps, useSetup } from './setup';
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

function ProviderCard({ provider, setup }: { provider: ProviderStatus; setup: SetupState | null }) {
  const guide = provider.id === 'demo' ? null : provider.id;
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
          <summary>{GUIDES[guide].title}</summary>
          <SetupSteps guide={guide} setup={setup} />
        </details>
      )}
    </li>
  );
}

export function Connections() {
  const { resource, reload: reloadProviders } = useProviders();
  const setup = useSetup();
  const reload = () => {
    reloadProviders();
    setup.reload();
  };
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
          {[...resource.data].sort((a, b) => Number(a.demo) - Number(b.demo)).map((provider) => <ProviderCard key={provider.id} provider={provider} setup={setup.resource.state === 'ready' ? setup.resource.data : null} />)}
        </ul>
      )}
    </section>
  );
}

export function minutes(ms: number): string {
  return `${Math.round(ms / 60_000)} min`;
}

/** How to set an AICC variable on the system AICC runs on. */
function SetVariableHint() {
  const { resource } = useSetup();
  if (resource.state !== 'ready') return null;
  const example = resource.data.platform === 'win32'
    ? 'setx AICC_OLLAMA_HOST http://127.0.0.1:11434'
    : 'export AICC_OLLAMA_HOST=http://127.0.0.1:11434';
  const where = resource.data.platform === 'win32'
    ? 'Na Windows ustawisz zmienną na stałe dla swojego konta, np.:'
    : 'Na tym systemie dopisz zmienną do ~/.zshrc albo ~/.bashrc, np.:';
  return <p className="small">{where} <Command>{example}</Command> Potem uruchom AICC ponownie.</p>;
}

function Configuration() {
  const { resource, reload } = useResource(() => api<AppSettings>(SETTINGS_PATH), 'settings');
  return (
    <section className="card" aria-labelledby="config-heading">
      <h2 id="config-heading">Konfiguracja</h2>
      <p className="muted small">Wartości ustawiasz zmiennymi środowiskowymi przed uruchomieniem AICC. Zmiana wymaga ponownego uruchomienia AICC.</p>
      <SetVariableHint />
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
      <SetupCard />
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
