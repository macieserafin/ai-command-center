export const HEALTH_PATH = '/api/health';
export const SESSION_PATH = '/api/v1/session';
export const WORKSPACES_PATH = '/api/v1/workspaces';
export const RUNS_PATH = '/api/v1/runs';
export const PROVIDERS_PATH = '/api/v1/providers';
export const CONVERSATIONS_PATH = '/api/v1/conversations';
export const SETTINGS_PATH = '/api/v1/settings';
/** Longest message or task text accepted by the API. */
export const MAXIMUM_PROMPT_LENGTH = 16_000;

export function conversationPath(conversationId: string): string {
  return `${CONVERSATIONS_PATH}/${encodeURIComponent(conversationId)}`;
}

export function runPath(runId: string): string {
  return `${RUNS_PATH}/${encodeURIComponent(runId)}`;
}

export function cancelPath(runId: string): string {
  return `${runPath(runId)}/cancel`;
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

/**
 * `cancelling`: the owner asked to stop a running run and AICC is waiting for the agent to confirm.
 * `cancelled`: stopped on request, and the stop is confirmed (or the run never started).
 * `interrupted`: ended without confirmation, so the outcome is unknown.
 */
export type RunStatus = 'queued' | 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
export type FinishedRunStatus = Exclude<RunStatus, 'queued' | 'running' | 'cancelling'>;

export function isFinishedRun(status: RunStatus): status is FinishedRunStatus {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled' || status === 'interrupted';
}

export const PROVIDER_IDS = ['demo', 'ollama', 'codex', 'claude'] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];
export const MODEL_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$';
export const SESSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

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
  /** The chat this run answers; null for a standalone task. */
  conversationId: string | null;
  provider: ProviderId;
  model: string | null;
  status: RunStatus;
  createdAt: string;
  /** null when the provider reported no usage: unknown. */
  usage: RunUsage | null;
}

export interface StartRun {
  workspaceId: string;
  /** Sends the prompt as the next message of this chat (same workspace). */
  conversationId?: string;
  prompt: string;
  provider?: ProviderId;
  model?: string;
}

/** A chat in a workspace. Each message is a run; the agent may change from one message to the next. */
export interface Conversation {
  id: string;
  workspaceId: string;
  /** Empty until the first message names the chat. */
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateConversation {
  workspaceId: string;
  title?: string;
}

/** One exchange: the owner's message and the agent's answer (model text so far). */
export interface ChatMessage {
  run: Run;
  prompt: string;
  reply: string;
  /** The agent's reasoning ("Proces myślowy"), empty when it showed none. Never sent back as history. */
  thinking: string;
  /** Seconds between the first and the last piece of reasoning; null without reasoning. */
  thinkingSeconds: number | null;
}

export interface ConversationDetail {
  conversation: Conversation;
  messages: ChatMessage[];
}

export interface RunEvent {
  id: number;
  runId: string;
  /** `output` carries model text; `thinking` the model's reasoning; `log` carries progress messages. */
  kind: RunStatus | 'log' | 'output' | 'thinking';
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

/** An earlier message of the chat, as the next agent sees it. */
export interface HistoryMessage {
  role: 'user' | 'assistant';
  text: string;
  /** Who answered, e.g. "Claude Code · sonnet". Assistant messages only. */
  agent?: string;
  /** How that answer ended when it did not succeed. Assistant messages only. */
  status?: 'failed' | 'cancelled' | 'interrupted';
}

/** Read-only configuration of this AICC instance. Each value is set through the environment variable named. */
export interface AppSettings {
  /** AICC_DATA_DIR */
  databaseFile: string;
  /** AICC_OLLAMA_HOST */
  ollamaHost: string;
  /** AICC_CODEX_PATH or discovery; null when Codex is not found. */
  codexPath: string | null;
  /** AICC_CLAUDE_PATH or discovery; null when Claude Code is not found. */
  claudePath: string | null;
  /** AICC_CLAUDE_AUTH; null means automatic (subscription when signed in). */
  claudeAuth: string | null;
  /** AICC_CLAUDE_MAX_BUDGET_USD */
  claudeBudgetUsd: number;
  /** AICC_OLLAMA_TIMEOUT_MS, AICC_CODEX_TIMEOUT_MS, AICC_CLAUDE_TIMEOUT_MS */
  timeoutsMs: { ollama: number; codex: number; claude: number };
  /** AICC_OLLAMA_PARALLEL, AICC_CODEX_PARALLEL, AICC_CLAUDE_PARALLEL: runs at the same time per agent. */
  parallel: { ollama: number; codex: number; claude: number };
}

export interface WorkerInput {
  provider: ProviderId;
  prompt: string;
  /** Earlier messages of the chat, oldest first; empty for a standalone task. */
  history: HistoryMessage[];
  /**
   * The agent's own session to continue (Claude Code session, Codex thread) when the previous message of
   * the chat went to the same agent and succeeded. The agent then gets the prompt alone; `history` is the
   * fallback when the session cannot be resumed.
   */
  resume: string | null;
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
  | { kind: 'log' | 'output' | 'thinking'; message: string }
  | { kind: 'usage'; usage: RunUsage }
  | { kind: 'result'; message: string }
  /** The agent's session for this run, kept so the next chat message can resume it. */
  | { kind: 'session'; id: string }
  /** failed: the provider certainly did not complete the work. interrupted: the outcome is uncertain. */
  | { kind: 'failed' | 'interrupted'; message: string }
  /** The run stopped on the owner's request and the agent confirmed it. */
  | { kind: 'cancelled'; message: string };

/** Control plane → worker after the input: stop the turn now. */
export interface WorkerCancel {
  kind: 'cancel';
}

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
