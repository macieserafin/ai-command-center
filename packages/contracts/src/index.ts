export const HEALTH_PATH = '/api/health';
export const SESSION_PATH = '/api/v1/session';
export const WORKSPACES_PATH = '/api/v1/workspaces';
export const RUNS_PATH = '/api/v1/runs';
export const PROVIDERS_PATH = '/api/v1/providers';

export function runPath(runId: string): string {
  return `${RUNS_PATH}/${encodeURIComponent(runId)}`;
}

export function runEventsPath(runId: string): string {
  return `${runPath(runId)}/events`;
}

export const CONTROL_PLANE_HEALTH = { service: 'control-plane', status: 'ok' } as const;
export const WORKER_READY = { service: 'worker', status: 'ready' } as const;

export interface Workspace {
  id: string;
  name: string;
  directory: string;
  createdAt: string;
}

export interface RegisterWorkspace {
  name: string;
  directory: string;
}

export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'interrupted';
export type FinishedRunStatus = Exclude<RunStatus, 'queued' | 'running'>;

export function isFinishedRun(status: RunStatus): status is FinishedRunStatus {
  return status === 'succeeded' || status === 'failed' || status === 'interrupted';
}

export const PROVIDER_IDS = ['demo', 'ollama', 'codex', 'claude'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];
export const MODEL_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$';

/** Usage reported by the provider. A null field means the provider did not report it (unknown, not zero). */
export const USAGE_SOURCES = ['ollama', 'codex', 'claude'] as const;
export interface RunUsage {
  source: (typeof USAGE_SOURCES)[number];
  inputTokens: number | null;
  outputTokens: number | null;
  inferenceMs: number | null;
  /** The provider's own cost estimate in USD (e.g. Claude Code `total_cost_usd`). Never a billed cost. */
  estimatedCostUsd: number | null;
  /**
   * What the run draws on: an API key (pay per use) or a subscription limit, where the cost estimate is
   * only a reference value. null when unknown.
   */
  billing: RunBilling | null;
}
export const RUN_BILLING = ['api-key', 'subscription'] as const;
export type RunBilling = (typeof RUN_BILLING)[number];

export interface Run {
  id: string;
  workspaceId: string;
  provider: ProviderId;
  model: string | null;
  status: RunStatus;
  createdAt: string;
  /** null when the provider reported no usage: unknown. */
  usage: RunUsage | null;
}

export interface StartRun {
  workspaceId: string;
  prompt: string;
  provider?: ProviderId;
  model?: string;
}

export interface RunEvent {
  id: number;
  runId: string;
  /** `output` carries model text; `log` carries progress messages. */
  kind: RunStatus | 'log' | 'output';
  message: string;
  at: string;
}

export interface ProviderModel {
  name: string;
  sizeBytes: number | null;
  family: string | null;
  parameterSize: string | null;
}

export interface ProviderStatus {
  id: ProviderId;
  name: string;
  demo: boolean;
  state: 'available' | 'unavailable' | 'error';
  detail: string;
  version: string | null;
  /** How the provider is reached or signed in, e.g. "ChatGPT" for Codex. null when not applicable. */
  mode: string | null;
  /** Execution profile applied by AICC, e.g. "P1 · tylko odczyt". null when not applicable. */
  profile: string | null;
  models: ProviderModel[];
  checkedAt: string;
}

export interface WorkerInput {
  provider: ProviderId;
  prompt: string;
  model: string | null;
  /** Ollama origin (loopback). */
  host: string | null;
  /** Codex executable resolved by the control plane. */
  executable: string | null;
  /** Canonical workspace directory the run is bound to. */
  cwd: string | null;
  /** Claude Code spend cap for the run (`--max-budget-usd`, an estimate). */
  budgetUsd: number | null;
}

export type WorkerOutput =
  | { kind: 'log' | 'output'; message: string }
  | { kind: 'usage'; usage: RunUsage }
  | { kind: 'result'; message: string }
  /** failed: the provider certainly did not complete the work. interrupted: the outcome is uncertain. */
  | { kind: 'failed' | 'interrupted'; message: string };

export function isControlPlaneHealth(value: unknown): value is typeof CONTROL_PLANE_HEALTH {
  return (
    typeof value === 'object' &&
    value !== null &&
    'service' in value &&
    value.service === CONTROL_PLANE_HEALTH.service &&
    'status' in value &&
    value.status === CONTROL_PLANE_HEALTH.status
  );
}
