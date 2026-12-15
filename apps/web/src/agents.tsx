import { MODEL_CATALOG, PROVIDERS_PATH } from '@aicc/contracts';
import type { ProviderId, ProviderModel, ProviderStatus } from '@aicc/contracts';
import { useEffect, useId, useState } from 'react';
import { api } from './api';
import type { Resource } from './resource';
import { useResource } from './resource';

export const AGENT_NAMES: Record<ProviderId, string> = {
  demo: 'Provider testowy', ollama: 'Ollama', codex: 'Codex', claude: 'Claude Code',
};
export const AGENT_ORDER: ProviderId[] = ['claude', 'codex', 'ollama', 'demo'];

export function loadProviders() {
  return api<ProviderStatus[]>(PROVIDERS_PATH);
}

/** Provider checks, refreshed whenever AICC data changes elsewhere in the app. */
export function useProviders() {
  const providers = useResource(loadProviders, 'providers');
  useChanges(providers.reload);
  return providers;
}

/** Other views announce created projects, chats and runs; lists reload on it. */
export function notifyChange(): void {
  window.dispatchEvent(new Event('aicc:changed'));
}

export function useChanges(reload: () => void): void {
  useEffect(() => {
    window.addEventListener('aicc:changed', reload);
    return () => window.removeEventListener('aicc:changed', reload);
  }, [reload]);
}

/**
 * The agent and model for the next message or task: the owner's last pick (kept in this browser), else
 * the first agent that is ready, else the test provider.
 */
export function useAgentSelection(providers: Resource<ProviderStatus[]>) {
  const [picked, setPicked] = useState<ProviderId | null>(() => {
    const saved = localStorage.getItem('aicc.agent');
    return AGENT_ORDER.includes(saved as ProviderId) ? saved as ProviderId : null;
  });
  const [model, setModel] = useState(() => localStorage.getItem('aicc.model') ?? '');
  const firstReady = providers.state === 'ready'
    ? AGENT_ORDER.find((id) => id !== 'demo' && providers.data.some((provider) => provider.id === id && provider.state === 'available'))
    : undefined;
  const provider = picked ?? firstReady ?? 'demo';
  return {
    provider,
    model,
    setProvider: (next: ProviderId) => {
      setPicked(next);
      setModel('');
      localStorage.setItem('aicc.agent', next);
      localStorage.removeItem('aicc.model');
    },
    setModel: (next: string) => {
      setModel(next);
      localStorage.setItem('aicc.model', next);
    },
  };
}

export interface AgentChoice {
  status: ProviderStatus | undefined;
  /** Codex and Claude Code may run on their default model; Ollama needs an installed model. */
  allowDefault: boolean;
  selectedModel: string;
  ready: boolean;
  name: string;
}

export function agentChoice(providers: Resource<ProviderStatus[]>, provider: ProviderId, model: string): AgentChoice {
  const status = providers.state === 'ready' && provider !== 'demo'
    ? providers.data.find((candidate) => candidate.id === provider)
    : undefined;
  const models = status?.models ?? [];
  const allowDefault = provider === 'codex' || provider === 'claude';
  const selectedModel = models.some((candidate) => candidate.name === model) ? model : allowDefault ? '' : models[0]?.name ?? '';
  const ready = provider === 'demo' || (status?.state === 'available' && (allowDefault || models.length > 0));
  return { status, allowDefault, selectedModel, ready, name: AGENT_NAMES[provider] };
}

export function agentNote(provider: ProviderId, status: ProviderStatus | undefined): string | null {
  if (provider === 'codex') {
    return 'Codex pracuje w katalogu projektu w sandboxie tylko do odczytu. Nie zmienia plików, nie prosi o zgody i nie używa wtyczek, MCP ani wyszukiwania w sieci.';
  }
  if (provider === 'claude') {
    return `Claude Code czyta pliki projektu (Read, Grep, Glob) bez poleceń, zapisu, MCP, wtyczek i hooków. ${status?.mode === 'Subskrypcja Claude'
      ? 'Działa na Twojej subskrypcji Claude, w którą logujesz się sam w Claude Code, i zużywa jej limit.'
      : 'Rozlicza się z klucza API, a każdy run ma limit kosztu podany w ustawieniach.'}`;
  }
  return null;
}

interface PickerProps {
  providers: ReturnType<typeof useProviders>;
  provider: ProviderId;
  model: string;
  onProvider: (provider: ProviderId) => void;
  onModel: (model: string) => void;
  /** Show the profile note under the picker. */
  notes?: boolean;
}

/** Agent and model selection, with the agent's readiness and how to connect it. */
export function AgentPicker({ providers, provider, model, onProvider, onModel, notes = true }: PickerProps) {
  const agentId = useId();
  const modelId = useId();
  const choice = agentChoice(providers.resource, provider, model);
  const models = choice.status?.models ?? [];
  const state = (id: ProviderId) => providers.resource.state === 'ready'
    ? providers.resource.data.find((candidate) => candidate.id === id)?.state
    : undefined;
  const note = notes ? agentNote(provider, choice.status) : null;

  return (
    <div className="picker-block">
      <div className="picker">
        <label className="visually-hidden" htmlFor={agentId}>Agent</label>
        <select id={agentId} value={provider} onChange={(event) => onProvider(event.target.value as ProviderId)}>
          {AGENT_ORDER.map((id) => (
            <option key={id} value={id}>
              {id === 'demo' ? 'Demo · provider testowy' : AGENT_NAMES[id]}
              {id !== 'demo' && state(id) && state(id) !== 'available' ? ' · niedostępny' : ''}
            </option>
          ))}
        </select>
        {provider !== 'demo' && (
          <>
            <label className="visually-hidden" htmlFor={modelId}>Model</label>
            <select id={modelId} value={choice.selectedModel} onChange={(event) => onModel(event.target.value)} disabled={!choice.ready}>
              {choice.allowDefault && <option value="">Model domyślny</option>}
              {provider === 'ollama' ? <OllamaOptions models={models} /> : models.map((candidate) => <option key={candidate.name} value={candidate.name}>{candidate.name}</option>)}
            </select>
          </>
        )}
        {providers.resource.state === 'loading' && provider !== 'demo' && <span className="picker-note" role="status">Sprawdzanie {choice.name}…</span>}
      </div>
      {provider === 'demo' && notes && (
        <p className="demo-banner small" role="note">
          <strong>Tryb demonstracyjny.</strong> Provider testowy symuluje przebieg bez modelu, narzędzi i połączeń sieciowych.
        </p>
      )}
      {note && <p className="picker-note" role="note">{note}</p>}
      {choice.status && !choice.ready && (
        <div className="notice notice-warning small" role="status">
          <p>{choice.status.detail}</p>
          <p><a href="#/ustawienia">Jak podłączyć {choice.name}</a> · <button type="button" className="ghost" onClick={providers.reload}>Sprawdź ponownie</button></p>
        </div>
      )}
    </div>
  );
}

/** Ollama models: the Uncensored catalogue first under friendly names, the rest under their own names. */
function OllamaOptions({ models }: { models: ProviderModel[] }) {
  const catalogue = MODEL_CATALOG.filter((entry) => models.some((model) => model.name === entry.model));
  const rest = models.filter((model) => !MODEL_CATALOG.some((entry) => entry.model === model.name));
  return (
    <>
      {catalogue.length > 0 && (
        <optgroup label="Uncensored">
          {catalogue.map((entry) => <option key={entry.model} value={entry.model}>{entry.name}</option>)}
        </optgroup>
      )}
      {rest.length > 0 && (catalogue.length > 0
        ? <optgroup label="Inne modele">{rest.map((model) => <option key={model.name} value={model.name}>{model.name}</option>)}</optgroup>
        : rest.map((model) => <option key={model.name} value={model.name}>{model.name}</option>))}
    </>
  );
}
