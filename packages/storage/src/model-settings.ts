import type { DatabaseSync } from 'node:sqlite';
import type { ModelSettings } from '@aicc/contracts';

function settingsFrom(row: Record<string, unknown>): ModelSettings {
  return {
    model: String(row.model),
    numCtx: row.num_ctx === null ? null : Number(row.num_ctx),
    temperature: row.temperature === null ? null : Number(row.temperature),
    keepAlive: row.keep_alive === null ? null : String(row.keep_alive),
    system: row.system === null ? null : String(row.system),
  };
}

/** The owner's settings per Ollama model name, global for every project and chat. */
export function createModelSettingsStore(db: DatabaseSync) {
  const all = db.prepare('SELECT * FROM model_settings ORDER BY model');
  const one = db.prepare('SELECT * FROM model_settings WHERE model = ?');
  const upsert = db.prepare(`
    INSERT INTO model_settings (model, num_ctx, temperature, keep_alive, system, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(model) DO UPDATE SET num_ctx = excluded.num_ctx, temperature = excluded.temperature,
      keep_alive = excluded.keep_alive, system = excluded.system, updated_at = excluded.updated_at
  `);
  const remove = db.prepare('DELETE FROM model_settings WHERE model = ?');
  return {
    list(): ModelSettings[] {
      return all.all().map(settingsFrom);
    },
    get(model: string): ModelSettings | null {
      const row = one.get(model);
      return row ? settingsFrom(row) : null;
    },
    /** Saves the settings; all empty removes them, so the model runs on its defaults. */
    put(settings: ModelSettings, now = Date.now()): void {
      const { model, numCtx, temperature, keepAlive, system } = settings;
      if (numCtx === null && temperature === null && keepAlive === null && system === null) {
        remove.run(model);
        return;
      }
      upsert.run(model, numCtx, temperature, keepAlive, system, new Date(now).toISOString());
    },
  };
}
