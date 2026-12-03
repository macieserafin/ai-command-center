import { SESSION_PATH } from '@aicc/contracts';

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

let session: Promise<void> | null = null;

export function openSession(renew = false): Promise<void> {
  if (!session || renew) {
    session = fetch(SESSION_PATH, { method: 'POST' }).then((response) => {
      if (response.status !== 204) throw new ApiError('Nie udało się otworzyć lokalnej sesji.', response.status);
    });
    session.catch(() => { session = null; });
  }
  return session;
}

async function send(path: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(path, { ...init, headers: { 'content-type': 'application/json', ...init.headers } });
  } catch {
    throw new ApiError('Lokalny serwer jest niedostępny.', 0);
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  try {
    await openSession();
  } catch (error) {
    throw error instanceof ApiError ? error : new ApiError('Lokalny serwer jest niedostępny.', 0);
  }
  let response = await send(path, init);
  if (response.status === 401) {
    await openSession(true);
    response = await send(path, init);
  }
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    const message = typeof body === 'object' && body && 'error' in body && typeof body.error === 'string'
      ? body.error
      : `Błąd serwera (${response.status}).`;
    throw new ApiError(message, response.status);
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}
