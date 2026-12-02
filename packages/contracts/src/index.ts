export const HEALTH_PATH = '/api/health';
export const SESSION_PATH = '/api/v1/session';
export const WORKSPACES_PATH = '/api/v1/workspaces';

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
