import type { Run, RunUsage } from '@aicc/contracts';
import { formatTime } from './status';

export const stateText: Record<string, string> = {
  available: 'Dostępny',
  unavailable: 'Niedostępny',
  error: 'Błąd',
};
export { formatTime };

export function ProviderBadge({ provider, model }: Pick<Run, 'provider' | 'model'>) {
  if (provider === 'demo') return <span className="tag tag-demo">Demo · provider testowy</span>;
  const names: Partial<Record<Run['provider'], string>> = { ollama: 'Ollama', codex: 'Codex', claude: 'Claude Code' };
  const name = names[provider] ?? 'Nieznany provider';
  const fallback = provider === 'codex' || provider === 'claude' ? ' · model domyślny' : '';
  return <span className="tag">{name}{model ? ` · ${model}` : fallback}</span>;
}

function amount(value: number | null, unit = ''): string {
  return value === null ? 'nieznane' : `${value.toLocaleString('pl-PL')}${unit}`;
}

function cost(usage: RunUsage): string {
  if (usage.estimatedCostUsd === null) return usage.billing === 'subscription' ? 'nie dotyczy · run zużył limit subskrypcji' : 'nieznany';
  const value = `${usage.estimatedCostUsd.toFixed(4)} USD`;
  return usage.billing === 'subscription'
    ? `${value} · wartość referencyjna, nie koszt: run zużył limit subskrypcji`
    : `${value} · estymacja providera, nie rozliczenie`;
}

const sourceName: Record<string, string> = { ollama: 'Ollama', codex: 'Codex', claude: 'Claude Code' };

export function UsageFacts({ run }: { run: Run }) {
  if (run.provider === 'demo') return <><dt>Użycie</dt><dd>nie dotyczy (provider testowy)</dd></>;
  const usage: RunUsage | null = run.usage;
  if (!usage) return <><dt>Użycie</dt><dd>nieznane · provider nie zgłosił liczników</dd></>;
  return (
    <>
      <dt>Tokeny wejścia</dt><dd>{amount(usage.inputTokens)}</dd>
      <dt>Tokeny wyjścia</dt><dd>{amount(usage.outputTokens)}</dd>
      <dt>{usage.source === 'ollama' ? 'Czas inferencji' : 'Czas tury'}</dt><dd>{amount(usage.inferenceMs, ' ms')}</dd>
      <dt>Źródło pomiaru</dt><dd>{sourceName[usage.source] ?? 'Nieznane'} (pomiar)</dd>
      <dt>Koszt</dt><dd>{cost(usage)}</dd>
    </>
  );
}
