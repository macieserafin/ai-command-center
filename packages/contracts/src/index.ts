export const HEALTH_PATH = '/api/health';
export const SESSION_PATH = '/api/v1/session';
export const WORKSPACES_PATH = '/api/v1/workspaces';
export const RUNS_PATH = '/api/v1/runs';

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

export interface Run {
  id: string;
  workspaceId: string;
  status: RunStatus;
  createdAt: string;
}

export interface StartRun {
  workspaceId: string;
  prompt: string;
}

export interface RunEvent {
  id: number;
  runId: string;
  kind: RunStatus | 'log';
  message: string;
  at: string;
}

export interface FakeWorkerInput {
  prompt: string;
}

export type FakeWorkerOutput = { kind: 'log' | 'result'; message: string };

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
