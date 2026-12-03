import { PROVIDERS_PATH } from '@aicc/contracts';
import type { ProviderStatus, Run, RunUsage } from '@aicc/contracts';
import { api } from './api';
import { Empty, ErrorNotice, Loading, useResource } from './resource';
import { formatTime } from './status';

export function loadProviders() {
  return api<ProviderStatus[]>(PROVIDERS_PATH);
}

const stateText: Record<ProviderStatus['state'], string> = {
  available: 'Dostępny',
  unavailable: 'Niedostępny',
  error: 'Błąd',
};

export function ProviderBadge({ provider, model }: Pick<Run, 'provider' | 'model'>) {
  if (provider === 'demo') return <span className="tag tag-demo">Demo · provider testowy</span>;
  const name = provider === 'ollama' ? 'Ollama' : provider === 'codex' ? 'Codex' : 'Nieznany provider';
  const fallback = provider === 'codex' ? ' · model domyślny' : '';
  return <span className="tag">{name}{model ? ` · ${model}` : fallback}</span>;
}

export function ProviderCards() {
  const { resource, reload } = useResource(loadProviders, 'providers');
  return (
    <section className="card" aria-labelledby="providers-heading">
      <h2 id="providers-heading">Providerzy</h2>
      {resource.state === 'loading' && <Loading label="Sprawdzanie providerów…" />}
      {resource.state === 'error' && <ErrorNotice message={resource.message} onRetry={reload} />}
      {resource.state === 'ready' && resource.data.length === 0 && <Empty><p>Brak skonfigurowanych providerów.</p></Empty>}
      {resource.state === 'ready' && resource.data.length > 0 && (
        <>
          <ul className="providers">
            {resource.data.map((provider) => (
              <li key={provider.id} className="provider" aria-label={provider.name}>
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
                <p className="muted">{provider.detail}</p>
                {provider.models.length > 0 && (
                  <p className="muted">Modele: {provider.models.map((model) => model.name).join(', ')}</p>
                )}
                <p className="muted small">
                  {provider.version ? `Wersja ${provider.version} · ` : ''}Sprawdzono {formatTime(provider.checkedAt)}
                </p>
              </li>
            ))}
          </ul>
          <button type="button" onClick={reload}>Sprawdź ponownie</button>
        </>
      )}
    </section>
  );
}

function amount(value: number | null, unit = ''): string {
  return value === null ? 'nieznane' : `${value.toLocaleString('pl-PL')}${unit}`;
}

export function UsageFacts({ run }: { run: Run }) {
  if (run.provider === 'demo') return <><dt>Użycie</dt><dd>nie dotyczy (provider testowy)</dd></>;
  const usage: RunUsage | null = run.usage;
  if (!usage) return <><dt>Użycie</dt><dd>nieznane · provider nie zgłosił liczników</dd></>;
  return (
    <>
      <dt>Tokeny wejścia</dt><dd>{amount(usage.inputTokens)}</dd>
      <dt>Tokeny wyjścia</dt><dd>{amount(usage.outputTokens)}</dd>
      <dt>{usage.source === 'codex' ? 'Czas tury' : 'Czas inferencji'}</dt><dd>{amount(usage.inferenceMs, ' ms')}</dd>
      <dt>Źródło pomiaru</dt><dd>{usage.source === 'codex' ? 'Codex' : 'Ollama'} (pomiar)</dd>
    </>
  );
}
