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
  /** The owner's settings for the Ollama model; absent or null means the defaults. */
  ollamaSettings?: Omit<ModelSettings, 'model'> | null;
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

export const UNCENSORED_PATH = '/api/v1/uncensored';

/** A local model from the Uncensored catalogue; names checked in the Ollama registry on 15.12.2026. */
export interface CatalogModel {
  /** Friendly name shown in AICC. */
  name: string;
  /** The Ollama model name to pull and run. */
  model: string;
  purpose: string;
  /** Whether the model streams reasoning before the answer. */
  thinks: boolean;
  /** Approximate download size; an installed model shows its real size from Ollama. */
  sizeGb: number;
}

export const MODEL_CATALOG: readonly CatalogModel[] = [
  { name: 'Qwen 2.5 14B Abliterated', model: 'huihui_ai/qwen2.5-abliterate:14b', purpose: 'Szybki, mieści się w VRAM', thinks: false, sizeGb: 9 },
  { name: 'Qwen 3 14B Abliterated', model: 'huihui_ai/qwen3-abliterated:14b', purpose: 'Ogólny, dobrze po polsku', thinks: true, sizeGb: 9 },
  { name: 'Qwen 3.5 35B-A3B Abliterated', model: 'huihui_ai/qwen3.5-abliterated:35b-a3b', purpose: 'Najmocniejszy (MoE)', thinks: true, sizeGb: 23 },
  { name: 'Mistral Small 24B Abliterated', model: 'huihui_ai/mistral-small-abliterated:24b', purpose: 'Kreatywny, scenariusze', thinks: false, sizeGb: 14 },
  { name: 'DeepSeek-R1 14B Abliterated', model: 'huihui_ai/deepseek-r1-abliterated:14b', purpose: 'Głęboka analiza', thinks: true, sizeGb: 9 },
  { name: 'Qwen 3.6 27B Abliterated', model: 'huihui_ai/Qwen3.6-abliterated:27b', purpose: 'Mocny, ogólny', thinks: true, sizeGb: 17 },
  { name: 'Qwen 3.5 9B Abliterated', model: 'huihui_ai/qwen3.5-abliterated:9b', purpose: 'Lekki i szybki', thinks: true, sizeGb: 6.6 },
  { name: 'Qwen 2.5 Coder 14B Abliterated', model: 'huihui_ai/qwen2.5-coder-abliterate:14b', purpose: 'Kod', thinks: false, sizeGb: 9 },
];

/** GPU, its memory and system memory; null where AICC could not check. */
export interface Hardware {
  gpu: string | null;
  vramGb: number | null;
  ramGb: number | null;
}

export type FitRating = 'vram' | 'ram' | 'too-big' | 'unknown';

/** VRAM AICC leaves free for the context and the desktop, and RAM it leaves to the system. */
const VRAM_SPARE_GB = 1.5;
const RAM_SPARE_GB = 8;

/** Whether a model of this size fits in VRAM, spills partly to RAM (slower), or is too big; unknown without a VRAM reading. */
export function fitRating(sizeGb: number, hardware: Hardware): FitRating {
  if (hardware.vramGb === null) return 'unknown';
  if (sizeGb <= hardware.vramGb - VRAM_SPARE_GB) return 'vram';
  if (hardware.ramGb !== null && sizeGb <= hardware.vramGb + hardware.ramGb - RAM_SPARE_GB) return 'ram';
  return hardware.ramGb === null ? 'unknown' : 'too-big';
}

export interface CatalogStatus extends CatalogModel {
  installed: boolean;
  /** The real size of an installed model, else the catalogue estimate. */
  sizeBytes: number;
  fit: FitRating;
}

/** What the Uncensored page shows. */
export interface UncensoredState {
  hardware: Hardware;
  ollama: ProviderStatus['state'];
  models: CatalogStatus[];
  /** Installed Ollama models outside the catalogue. */
  others: ProviderModel[];
}

/** The model download: GET its state, POST to start, DELETE to stop. */
export const PULL_PATH = '/api/v1/uncensored/pull';
/** SSE with every change of the download state. */
export const PULL_EVENTS_PATH = '/api/v1/uncensored/pull/events';
/** DELETE with `{ model }` removes an installed Ollama model. */
export const MODELS_PATH = '/api/v1/uncensored/models';

/** The one model download AICC runs at a time; it lives in memory and is gone after a restart. */
export interface PullState {
  model: string;
  state: 'pulling' | 'done' | 'failed' | 'cancelled';
  /** Ollama's own step, e.g. "pulling manifest". */
  status: string;
  completedBytes: number | null;
  totalBytes: number | null;
  /** Null until Ollama reports the sizes. */
  percent: number | null;
  error: string | null;
}

/** POST opens a terminal in a project (or the home folder), optionally running a catalogue command. */
export const TERMINAL_PATH = '/api/v1/terminal';
export type TerminalPlatform = 'win32' | 'darwin' | 'linux';

/** A command AICC may run in a terminal. Only these, by id: AICC never runs agent or file text. */
export interface TerminalCommand {
  label: string;
  /** The command per system; `{model}` is replaced by a catalogue model name. */
  command: Partial<Record<TerminalPlatform, string>>;
  /** Takes a model from the Uncensored catalogue. */
  model?: true;
  /** Downloads and runs a script from the network or needs sudo: the owner confirms the exact command first. */
  confirm?: true;
}

export const TERMINAL_COMMANDS = {
  'ollama-serve': { label: 'Uruchom serwer Ollama', command: { win32: 'ollama serve', darwin: 'ollama serve', linux: 'ollama serve' } },
  'ollama-list': { label: 'Lista modeli Ollama', command: { win32: 'ollama list', darwin: 'ollama list', linux: 'ollama list' } },
  'ollama-ps': { label: 'Modele w pamięci', command: { win32: 'ollama ps', darwin: 'ollama ps', linux: 'ollama ps' } },
  'ollama-run': { label: 'Rozmowa z modelem w terminalu', command: { win32: 'ollama run {model}', darwin: 'ollama run {model}', linux: 'ollama run {model}' }, model: true },
  'ollama-version': { label: 'Wersja Ollama', command: { win32: 'ollama --version', darwin: 'ollama --version', linux: 'ollama --version' } },
  'ollama-install': {
    label: 'Instalacja Ollama',
    command: { win32: 'winget install --id Ollama.Ollama -e', linux: 'curl -fsSL https://ollama.com/install.sh | sh' },
    confirm: true,
  },
  'ollama-env': {
    label: 'Zmienne Ollama dla VRAM',
    command: {
      win32: 'setx OLLAMA_FLASH_ATTENTION 1; setx OLLAMA_KV_CACHE_TYPE q8_0',
      darwin: 'launchctl setenv OLLAMA_FLASH_ATTENTION 1; launchctl setenv OLLAMA_KV_CACHE_TYPE q8_0',
      linux: 'sudo mkdir -p /etc/systemd/system/ollama.service.d && printf \'[Service]\\nEnvironment="OLLAMA_FLASH_ATTENTION=1"\\nEnvironment="OLLAMA_KV_CACHE_TYPE=q8_0"\\n\' | sudo tee /etc/systemd/system/ollama.service.d/aicc.conf && sudo systemctl daemon-reload && sudo systemctl restart ollama',
    },
    confirm: true,
  },
  'codex-install': { label: 'Instalacja Codex', command: { win32: 'npm install -g @openai/codex', darwin: 'npm install -g @openai/codex', linux: 'npm install -g @openai/codex' } },
  'codex-login': { label: 'Logowanie do Codex', command: { win32: 'codex login', darwin: 'codex login', linux: 'codex login' } },
  'claude-install': {
    label: 'Instalacja Claude Code',
    command: { win32: 'irm https://claude.ai/install.ps1 | iex', darwin: 'curl -fsSL https://claude.ai/install.sh | bash', linux: 'curl -fsSL https://claude.ai/install.sh | bash' },
    confirm: true,
  },
  'claude-login': { label: 'Logowanie do Claude Code', command: { win32: 'claude auth login', darwin: 'claude auth login', linux: 'claude auth login' } },
  'desktop-shortcut': {
    label: 'Skrót AICC na pulpicie',
    command: {
      win32: "$s = (New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Desktop') + '\\AI Command Center.lnk'); $s.TargetPath = '{node}'; $s.Arguments = 'apps\\control-plane\\dist\\app-launcher.js'; $s.WorkingDirectory = '{aiccDir}'; $s.WindowStyle = 7; $s.Save(); 'Skrót utworzony na pulpicie.'",
      linux: "'{node}' '{aiccDir}/apps/control-plane/dist/desktop-shortcut.js'",
    },
  },
} satisfies Record<string, TerminalCommand>;
export type TerminalCommandId = keyof typeof TERMINAL_COMMANDS;

export interface TerminalRequest {
  workspaceId?: string;
  commandId?: TerminalCommandId;
  model?: string;
  /** Required for commands marked `confirm`. */
  confirmed?: boolean;
}

/** `opened`: the terminal started. `copy`: no terminal was found; the owner runs the command by hand. */
export type TerminalResult = { state: 'opened'; terminal: string } | { state: 'copy'; command: string | null; directory: string };

/** The command text for this system, or null when the catalogue has none for it. */
export function terminalCommandText(id: TerminalCommandId, platform: TerminalPlatform, model?: string, aiccDirectory = '', node = ''): string | null {
  const entry: TerminalCommand = TERMINAL_COMMANDS[id];
  const text = entry.command[platform];
  if (!text) return null;
  return (entry.model ? text.replace('{model}', model ?? '') : text).replace(/\{(aiccDir|node)\}/g, (_placeholder, key) => {
    const value = key === 'node' ? node : aiccDirectory;
    return value.replaceAll("'", platform === 'win32' ? "''" : "'\\''");
  });
}

/** What the setup guides check on the computer AICC runs on. */
export const SETUP_PATH = '/api/v1/setup';
export type SetupCheckId = 'ollama-installed' | 'ollama-running' | 'ollama-env' | 'codex-found' | 'claude-found' | 'desktop-shortcut';
export interface SetupCheck {
  /** `unknown` when AICC cannot read it on this system, never a guess. */
  state: 'ok' | 'missing' | 'unknown';
  detail: string | null;
}
export interface SetupState {
  platform: TerminalPlatform;
  /** The AICC checkout the desktop shortcut starts, and the Node.js that runs it. */
  aiccDirectory: string;
  node: string;
  checks: Record<SetupCheckId, SetupCheck>;
}

/** GET lists the saved Ollama model settings; PUT saves one model's (all empty: back to the defaults). */
export const MODEL_SETTINGS_PATH = '/api/v1/model-settings';

/** Settings of one Ollama model, global for its name. Null means the Ollama or model default. */
export interface ModelSettings {
  model: string;
  /** Context length (`num_ctx`); more uses more VRAM. */
  numCtx: number | null;
  temperature: number | null;
  /** How long Ollama keeps the model in memory after a run, e.g. `10m`, `1h`, `0` or `-1` (always). */
  keepAlive: string | null;
  /** System prompt sent before the conversation. */
  system: string | null;
}

export const MODEL_SETTINGS_LIMITS = {
  numCtx: { minimum: 512, maximum: 131_072 },
  temperature: { minimum: 0, maximum: 2 },
  keepAlive: '^(-1|0|[1-9][0-9]{0,5}[smh]?)$',
  systemLength: 4000,
} as const;

/** The step line that says which settings a run went with. */
export function modelSettingsSummary(settings: Omit<ModelSettings, 'model'>): string | null {
  const parts = [
    settings.numCtx !== null && `kontekst ${settings.numCtx}`,
    settings.temperature !== null && `temperatura ${settings.temperature}`,
    settings.keepAlive !== null && `w pamięci ${settings.keepAlive}`,
    settings.system !== null && 'prompt systemowy',
  ].filter(Boolean);
  return parts.length > 0 ? `Ustawienia modelu: ${parts.join(', ')}.` : null;
}

/** GET: the project's files, read-only. */
export function workspaceFilesPath(workspaceId: string): string {
  return `${WORKSPACES_PATH}/${encodeURIComponent(workspaceId)}/files`;
}

/** GET `?path=`: a read-only preview of one file of the project. */
export function workspaceFilePath(workspaceId: string): string {
  return `${WORKSPACES_PATH}/${encodeURIComponent(workspaceId)}/file`;
}

/** GET: what changed in the project against its last commit. */
export function workspaceChangesPath(workspaceId: string): string {
  return `${WORKSPACES_PATH}/${encodeURIComponent(workspaceId)}/changes`;
}

/** Files AICC never opens or shows the content of: keys, certificates and secrets by name. */
export function isLockedPath(path: string): boolean {
  const parts = path.toLowerCase().split(/[\\/]/);
  const name = parts.at(-1) ?? '';
  return parts.includes('.git') || name.startsWith('.env') || /^id_(?:rsa|dsa|ecdsa|ed25519|xmss)/.test(name) || /\.(pem|key|p12|pfx)$/.test(name) ||
    name.includes('credentials') || name.includes('secret');
}

export const PREVIEW_LIMIT_BYTES = 1024 * 1024;

export interface ProjectFile {
  /** Relative to the project folder, with `/`. */
  path: string;
  locked: boolean;
}

export interface FileTree {
  /** Whether the list comes from Git (tracked and not ignored files) or from walking the folder. */
  git: boolean;
  files: ProjectFile[];
  /** More files than AICC lists. */
  truncated: boolean;
}

export interface FilePreview {
  path: string;
  kind: 'text' | 'binary' | 'too-large';
  size: number;
  /** The text; null for a binary or too large file. */
  content: string | null;
}

export type ChangeStatus = 'modified' | 'added' | 'deleted' | 'untracked' | 'conflict';

export interface ChangedFile {
  path: string;
  status: ChangeStatus;
  /** Lines added and removed; null for a binary file or one AICC did not read. */
  added: number | null;
  removed: number | null;
  locked: boolean;
  /** Unified diff against the last commit; null for a secret, a binary or too large file, or past the limit. */
  patch: string | null;
}

export interface ChangesState {
  git: boolean;
  files: ChangedFile[];
  /** Some diffs were left out because the changes are too large to show. */
  truncated: boolean;
}
