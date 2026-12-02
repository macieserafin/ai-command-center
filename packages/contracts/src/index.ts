export const HEALTH_PATH = '/api/health';

export const CONTROL_PLANE_HEALTH = { service: 'control-plane', status: 'ok' } as const;
export const WORKER_READY = { service: 'worker', status: 'ready' } as const;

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
