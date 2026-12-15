import { MODEL_SETTINGS_LIMITS, MODEL_SETTINGS_PATH } from '@aicc/contracts';
import type { ModelSettings } from '@aicc/contracts';
import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { api } from './api';

const keepAlivePattern = new RegExp(MODEL_SETTINGS_LIMITS.keepAlive);

/** Rough hint: how much VRAM is left for the context once the model weights are in it. */
export function contextHint(numCtx: number | null, vramGb: number | null, sizeGb: number | null): string | null {
  if (vramGb === null || sizeGb === null) return null;
  const spare = vramGb - sizeGb;
  if (spare < 1) return 'Model sam zajmuje prawie całą VRAM: większy kontekst trafi do RAM i spowolni odpowiedzi.';
  if (numCtx !== null && numCtx > 8192 && spare < 4) {
    return `Zostaje ok. ${spare.toFixed(1)} GB VRAM na kontekst. ${numCtx} tokenów może się nie zmieścić: część modelu przejdzie do RAM i odpowiedzi zwolnią.`;
  }
  return `Zostaje ok. ${spare.toFixed(1)} GB VRAM na kontekst. Więcej kontekstu to więcej VRAM; przy braku miejsca Ollama przenosi część do RAM.`;
}

interface Props {
  model: string;
  saved: ModelSettings | null;
  vramGb: number | null;
  sizeBytes: number | null;
  onSaved: () => void;
}

const text = (value: number | string | null) => (value === null ? '' : String(value));

/** The owner's settings for one Ollama model: global for its name, used by every run on it. */
export function ModelSettingsPanel({ model, saved, vramGb, sizeBytes, onSaved }: Props) {
  const id = useId();
  const [numCtx, setNumCtx] = useState(text(saved?.numCtx ?? null));
  const [temperature, setTemperature] = useState(text(saved?.temperature ?? null));
  const [keepAlive, setKeepAlive] = useState(text(saved?.keepAlive ?? null));
  const [system, setSystem] = useState(saved?.system ?? '');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const parsedCtx = numCtx.trim() === '' ? null : Number(numCtx);
  const ctxValid = parsedCtx === null || (Number.isInteger(parsedCtx) && parsedCtx >= MODEL_SETTINGS_LIMITS.numCtx.minimum && parsedCtx <= MODEL_SETTINGS_LIMITS.numCtx.maximum);
  const parsedTemperature = temperature.trim() === '' ? null : Number(temperature.replace(',', '.'));
  const temperatureValid = parsedTemperature === null || (Number.isFinite(parsedTemperature) && parsedTemperature >= 0 && parsedTemperature <= 2);
  const keepAliveValid = keepAlive.trim() === '' || keepAlivePattern.test(keepAlive.trim());
  const systemValid = system.length <= MODEL_SETTINGS_LIMITS.systemLength;
  const hint = contextHint(ctxValid ? parsedCtx : null, vramGb, sizeBytes === null ? null : sizeBytes / 1e9);

  async function save(settings: ModelSettings, message: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await api<ModelSettings>(MODEL_SETTINGS_PATH, { method: 'PUT', body: JSON.stringify(settings) });
      setNotice(message);
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Nie udało się zapisać ustawień.');
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!ctxValid || !temperatureValid || !keepAliveValid || !systemValid) return;
    void save({ model, numCtx: parsedCtx, temperature: parsedTemperature, keepAlive: keepAlive.trim() || null, system: system.trim() || null }, 'Zapisano. Następne runy na tym modelu użyją tych ustawień.');
  }

  function reset() {
    setNumCtx('');
    setTemperature('');
    setKeepAlive('');
    setSystem('');
    void save({ model, numCtx: null, temperature: null, keepAlive: null, system: null }, 'Przywrócono domyślne ustawienia modelu.');
  }

  return (
    <details className="model-settings">
      <summary>Ustawienia modelu{saved ? ' · własne' : ''}</summary>
      <form onSubmit={submit} aria-label={`Ustawienia ${model}`} noValidate>
        <p className="muted small">Puste pole to wartość domyślna Ollama lub modelu. Ustawienia działają we wszystkich projektach i czatach.</p>
        <label htmlFor={`${id}-ctx`}>Długość kontekstu (tokeny)</label>
        <input id={`${id}-ctx`} inputMode="numeric" placeholder="domyślnie" value={numCtx} onChange={(event) => setNumCtx(event.target.value)} aria-invalid={!ctxValid} aria-describedby={`${id}-ctx-help`} />
        <p id={`${id}-ctx-help`} className={`small ${ctxValid ? 'muted' : 'field-error'}`}>
          {ctxValid ? hint ?? 'Od 512 do 131072.' : 'Podaj liczbę całkowitą od 512 do 131072.'}
        </p>
        <label htmlFor={`${id}-temp`}>Temperatura</label>
        <input id={`${id}-temp`} inputMode="decimal" placeholder="domyślnie" value={temperature} onChange={(event) => setTemperature(event.target.value)} aria-invalid={!temperatureValid} aria-describedby={`${id}-temp-help`} />
        <p id={`${id}-temp-help`} className={`small ${temperatureValid ? 'muted' : 'field-error'}`}>
          {temperatureValid ? 'Od 0 (przewidywalnie) do 2 (swobodnie).' : 'Podaj liczbę od 0 do 2.'}
        </p>
        <label htmlFor={`${id}-keep`}>Czas w pamięci po runie</label>
        <input id={`${id}-keep`} placeholder="domyślnie (5m)" value={keepAlive} onChange={(event) => setKeepAlive(event.target.value)} aria-invalid={!keepAliveValid} aria-describedby={`${id}-keep-help`} />
        <p id={`${id}-keep-help`} className={`small ${keepAliveValid ? 'muted' : 'field-error'}`}>
          {keepAliveValid ? 'Np. 30s, 10m, 1h; 0 zwalnia VRAM od razu, -1 trzyma model zawsze.' : 'Podaj np. 30s, 10m, 1h, 0 albo -1.'}
        </p>
        <label htmlFor={`${id}-system`}>Prompt systemowy</label>
        <textarea id={`${id}-system`} rows={3} placeholder="brak" value={system} onChange={(event) => setSystem(event.target.value)} aria-invalid={!systemValid} />
        {!systemValid && <p className="small field-error">Najwyżej {MODEL_SETTINGS_LIMITS.systemLength} znaków.</p>}
        {error && <p className="field-error small" role="alert">{error}</p>}
        {notice && <p className="small" role="status">{notice}</p>}
        <div className="card-actions">
          <button type="submit" className="primary" disabled={busy || !ctxValid || !temperatureValid || !keepAliveValid || !systemValid}>Zapisz</button>
          {saved && <button type="button" className="ghost" onClick={reset} disabled={busy}>Przywróć domyślne</button>}
        </div>
      </form>
    </details>
  );
}
