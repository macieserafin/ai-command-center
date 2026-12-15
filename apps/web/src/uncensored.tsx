import { UNCENSORED_PATH } from '@aicc/contracts';
import type { CatalogStatus, FitRating, Hardware, UncensoredState } from '@aicc/contracts';
import { api } from './api';
import { ErrorNotice, Loading, useResource } from './resource';

const GB = 1024 ** 3;

export function formatSize(bytes: number | null): string {
  return bytes === null ? 'rozmiar nieznany' : `${(bytes / GB).toLocaleString('pl-PL', { maximumFractionDigits: 1 })} GB`;
}

const fitText: Record<FitRating, string> = {
  vram: 'Mieści się w VRAM',
  ram: 'Częściowo w RAM, wolniej',
  'too-big': 'Za duży na ten komputer',
  unknown: 'Dopasowanie nieznane',
};

function HardwareLine({ hardware }: { hardware: Hardware }) {
  const value = (gb: number | null) => (gb === null ? 'nieznane' : `${gb.toLocaleString('pl-PL')} GB`);
  return (
    <p className="muted small">
      GPU: {hardware.gpu ?? 'nieznane'} · VRAM: {value(hardware.vramGb)} · RAM: {value(hardware.ramGb)}
    </p>
  );
}

function ModelCard({ model }: { model: CatalogStatus }) {
  return (
    <li className="card model-card">
      <div className="card-head">
        <strong>{model.name}</strong>
        <span className={`tag ${model.installed ? "tag-installed" : ""}`}>{model.installed ? 'Zainstalowany' : 'Do pobrania'}</span>
      </div>
      <p className="small">{model.purpose}{model.thinks && <span className="tag">myśli</span>}</p>
      <p className="muted small"><code>{model.model}</code> · {formatSize(model.sizeBytes)}{!model.installed && ' (ok.)'}</p>
      <p className={`small fit fit-${model.fit}`}>{fitText[model.fit]}</p>
    </li>
  );
}

/** Local models without content filters: what is installed, what fits this computer, what to get. */
export function Uncensored() {
  const { resource, reload } = useResource(() => api<UncensoredState>(UNCENSORED_PATH), 'uncensored');
  if (resource.state === 'loading') return <Loading label="Sprawdzanie modeli…" />;
  if (resource.state === 'error') return <ErrorNotice message={resource.message} onRetry={reload} />;
  const { hardware, ollama, models, others } = resource.data;
  return (
    <>
      <section className="card" aria-labelledby="hardware-heading">
        <h2 id="hardware-heading">Ten komputer</h2>
        <HardwareLine hardware={hardware} />
        {ollama !== 'available' && <p className="small" role="status">Ollama nie działa. Uruchom ją, aby zobaczyć zainstalowane modele.</p>}
      </section>
      <section aria-labelledby="catalogue-heading">
        <h2 id="catalogue-heading">Katalog</h2>
        <ul className="model-grid" aria-label="Katalog modeli">
          {models.map((model) => <ModelCard key={model.model} model={model} />)}
        </ul>
      </section>
      <section className="card" aria-labelledby="others-heading">
        <h2 id="others-heading">Inne zainstalowane modele</h2>
        {others.length === 0 ? <p className="muted small">Brak innych modeli w Ollama.</p> : (
          <ul className="plain-list">
            {others.map((model) => <li key={model.name}><code>{model.name}</code> <span className="muted small">· {formatSize(model.sizeBytes)}</span></li>)}
          </ul>
        )}
      </section>
    </>
  );
}
