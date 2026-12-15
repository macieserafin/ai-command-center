import { MODELS_PATH, PULL_EVENTS_PATH, PULL_PATH, UNCENSORED_PATH, MODEL_SETTINGS_PATH } from '@aicc/contracts';
import type { CatalogStatus, FitRating, Hardware, ModelSettings, PullState, UncensoredState } from '@aicc/contracts';
import { ModelSettingsPanel } from './model-settings';
import { useEffect, useId, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { ErrorNotice, Loading, useResource } from './resource';
import { Command } from './settings';
import { TerminalButton } from './terminal';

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

/** The current download, kept live over SSE while it runs; a dropped stream checks again a second later. */
function usePull(onFinished: () => void) {
  const [pull, setPull] = useState<PullState | null>(null);
  const [generation, setGeneration] = useState(0);
  const finished = useRef(onFinished);
  finished.current = onFinished;
  useEffect(() => {
    let active = true;
    let source: EventSource | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    api<PullState | null>(PULL_PATH).then((state) => {
      if (!active) return;
      setPull(state);
      if (state?.state !== 'pulling') return;
      source = new EventSource(PULL_EVENTS_PATH);
      source.onmessage = (event) => {
        const next = JSON.parse(event.data) as PullState | null;
        setPull(next);
        if (next?.state !== 'pulling') {
          source?.close();
          finished.current();
        }
      };
      source.onerror = () => {
        source?.close();
        retry = setTimeout(() => setGeneration((value) => value + 1), 1000);
      };
    }, () => { if (active) setPull(null); });
    return () => {
      active = false;
      source?.close();
      clearTimeout(retry);
    };
  }, [generation]);
  return { pull, watch: () => setGeneration((value) => value + 1), setPull };
}

interface Removal { model: string; sizeBytes: number | null }

function DeleteDialog({ removal, onClose, onDeleted }: { removal: Removal | null; onClose: () => void; onDeleted: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  useEffect(() => {
    if (removal) {
      setError(null);
      dialog.current?.showModal();
    } else {
      dialog.current?.close();
    }
  }, [removal]);
  async function remove() {
    if (!removal) return;
    setBusy(true);
    setError(null);
    try {
      await api(MODELS_PATH, { method: 'DELETE', body: JSON.stringify({ model: removal.model }) });
      onDeleted();
      onClose();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Nieznany błąd.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <dialog ref={dialog} aria-labelledby={`${id}-title`} onClose={onClose}>
      <h2 id={`${id}-title`}>Usunąć model?</h2>
      <p><code>{removal?.model}</code> · {formatSize(removal?.sizeBytes ?? null)}</p>
      <p className="muted small">Nie da się tego cofnąć. Żeby znów go używać, trzeba będzie pobrać go ponownie.</p>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="actions">
        <button type="button" className="ghost" onClick={onClose}>Anuluj</button>
        <button type="button" className="danger" onClick={() => void remove()} disabled={busy}>{busy ? 'Usuwanie…' : 'Usuń model'}</button>
      </div>
    </dialog>
  );
}

const pullEnd: Record<Exclude<PullState['state'], 'pulling'>, string> = {
  done: 'Pobrano',
  failed: 'Pobieranie nie powiodło się',
  cancelled: 'Pobieranie przerwane',
};

interface CardProps {
  model: CatalogStatus;
  pull: PullState | null;
  onPull: (model: string) => void;
  onStop: () => void;
  onDelete: (removal: Removal) => void;
  ollamaReady: boolean;
  settings: ModelSettings | null;
  vramGb: number | null;
  onSettingsSaved: () => void;
}

function ModelCard({ model, pull, onPull, onStop, onDelete, ollamaReady, settings, vramGb, onSettingsSaved }: CardProps) {
  const mine = pull?.model === model.model ? pull : null;
  const pulling = mine?.state === 'pulling';
  const busy = pull?.state === 'pulling';
  return (
    <li className="card model-card">
      <div className="card-head">
        <strong>{model.name}</strong>
        <span className={`tag ${model.installed ? 'tag-installed' : ''}`}>
          {pulling ? (mine.percent === null ? 'Pobieranie…' : `Pobieranie ${mine.percent} %`) : model.installed ? 'Zainstalowany' : 'Do pobrania'}
        </span>
      </div>
      <p className="small">{model.purpose}{model.thinks && <span className="tag">myśli</span>}</p>
      <p className="muted small"><code>{model.model}</code> · {formatSize(model.sizeBytes)}{!model.installed && ' (ok.)'}</p>
      <p className={`small fit fit-${model.fit}`}>{fitText[model.fit]}</p>
      {pulling && (
        <>
          <progress max={100} value={mine.percent ?? undefined} aria-label={`Pobieranie ${model.name}`} />
          <p className="muted small" role="status">{mine.status}</p>
        </>
      )}
      {mine && mine.state !== 'pulling' && mine.state !== 'done' && (
        <p className={`small ${mine.state === 'failed' ? 'field-error' : 'muted'}`} role="status">{pullEnd[mine.state]}{mine.error && `: ${mine.error}`}</p>
      )}
      <div className="card-actions">
        {pulling ? <button type="button" onClick={onStop}>Przerwij</button>
          : model.installed ? (
            <>
              <TerminalButton commandId="ollama-run" model={model.model} />
              <button type="button" className="ghost" onClick={() => onDelete({ model: model.model, sizeBytes: model.sizeBytes })}>Usuń</button>
            </>
          )
            : <button type="button" onClick={() => onPull(model.model)} disabled={busy || !ollamaReady} title={busy ? 'Trwa inne pobieranie' : !ollamaReady ? 'Ollama nie działa' : undefined}>Pobierz</button>}
      </div>
      {model.installed && <ModelSettingsPanel model={model.model} saved={settings} vramGb={vramGb} sizeBytes={model.sizeBytes} onSaved={onSettingsSaved} />}
    </li>
  );
}

function VramTips() {
  return (
    <section className="card" aria-labelledby="vram-heading">
      <h2 id="vram-heading">Optymalizacja VRAM</h2>
      <p className="muted small">Dwie zmienne środowiskowe Ollamy zmniejszają zużycie pamięci karty. Ustaw je, a potem uruchom Ollamę ponownie.</p>
      <ul className="plain-list small">
        <li><Command>OLLAMA_FLASH_ATTENTION=1</Command> szybsza uwaga przy mniejszym zużyciu pamięci.</li>
        <li><Command>OLLAMA_KV_CACHE_TYPE=q8_0</Command> pamięć kontekstu o połowę mniejsza, prawie bez straty jakości.</li>
      </ul>
    </section>
  );
}

/** Local models without content filters: what is installed, what fits this computer, what to get. */
export function Uncensored() {
  const { resource, reload } = useResource(() => api<UncensoredState>(UNCENSORED_PATH), 'uncensored');
  const { resource: savedSettings, reload: reloadSettings } = useResource(() => api<ModelSettings[]>(MODEL_SETTINGS_PATH), 'model-settings');
  const { pull, watch, setPull } = usePull(reload);
  const [removal, setRemoval] = useState<Removal | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  async function act(request: () => Promise<PullState>) {
    setActionError(null);
    try {
      setPull(await request());
      watch();
    } catch (caught) {
      setActionError(caught instanceof ApiError ? caught.message : 'Nieznany błąd.');
    }
  }
  const startPull = (model: string) => void act(() => api<PullState>(PULL_PATH, { method: 'POST', body: JSON.stringify({ model }) }));
  const stopPull = () => void act(() => api<PullState>(PULL_PATH, { method: 'DELETE', body: '{}' }));
  if (resource.state === 'loading') return <Loading label="Sprawdzanie modeli…" />;
  if (resource.state === 'error') return <ErrorNotice message={resource.message} onRetry={reload} />;
  const { hardware, ollama, models, others } = resource.data;
  const settingsOf = (model: string) => (savedSettings.state === 'ready' ? savedSettings.data.find((item) => item.model === model) ?? null : null);
  const settingsReady = savedSettings.state === 'ready';
  return (
    <>
      <section className="card" aria-labelledby="hardware-heading">
        <h2 id="hardware-heading">Ten komputer</h2>
        <HardwareLine hardware={hardware} />
        <div className="card-actions"><TerminalButton className="ghost small" /></div>
        {ollama !== 'available' && <p className="small" role="status">Ollama nie działa. Uruchom ją, aby zobaczyć zainstalowane modele.</p>}
      </section>
      <VramTips />
      {actionError && <p className="field-error" role="alert">{actionError}</p>}
      <section aria-labelledby="catalogue-heading">
        <h2 id="catalogue-heading">Katalog</h2>
        <ul className="model-grid" aria-label="Katalog modeli">
          {models.map((model) => <ModelCard key={`${model.model}-${settingsReady}`} model={model} pull={pull} onPull={startPull} onStop={stopPull} onDelete={setRemoval} ollamaReady={ollama === 'available'} settings={settingsOf(model.model)} vramGb={hardware.vramGb} onSettingsSaved={reloadSettings} />)}
        </ul>
      </section>
      <section className="card" aria-labelledby="others-heading">
        <h2 id="others-heading">Inne zainstalowane modele</h2>
        {others.length === 0 ? <p className="muted small">Brak innych modeli w Ollama.</p> : (
          <ul className="plain-list">
            {others.map((model) => (
              <li key={model.name}>
                <code>{model.name}</code> <span className="muted small">· {formatSize(model.sizeBytes)}</span>{' '}
                <button type="button" className="ghost small" onClick={() => setRemoval({ model: model.name, sizeBytes: model.sizeBytes })} aria-label={`Usuń ${model.name}`}>Usuń</button>
                <ModelSettingsPanel key={`${model.name}-${settingsReady}`} model={model.name} saved={settingsOf(model.name)} vramGb={hardware.vramGb} sizeBytes={model.sizeBytes} onSaved={reloadSettings} />
              </li>
            ))}
          </ul>
        )}
      </section>
      <DeleteDialog removal={removal} onClose={() => setRemoval(null)} onDeleted={reload} />
    </>
  );
}
