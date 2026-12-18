let authToken: string | null = null;

export function setAuthToken(token: string | null): void {
  authToken = token;
}

export function getAuthToken(): string | null {
  return authToken;
}

const TRANSIENT_GATEWAY_STATUSES = new Set([502, 503, 504]);

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!headers.has('Content-Type') && init?.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (authToken) {
    headers.set('Authorization', `Bearer ${authToken}`);
  }

  let res = await fetch(path, { ...init, headers });

  // Retry once automatically on transient 502/503/504 gateway hiccups (e.g. cold container wake-up)
  if (TRANSIENT_GATEWAY_STATUSES.has(res.status) && !init?.signal?.aborted) {
    await new Promise((r) => setTimeout(r, 1200));
    if (!init?.signal?.aborted) {
      res = await fetch(path, { ...init, headers });
    }
  }

  if (res.status === 401) {
    if (path !== '/api/auth/login' && path !== '/api/auth/claim') {
      authToken = null;
    }
  }

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const fallbackMsg = TRANSIENT_GATEWAY_STATUSES.has(res.status)
      ? `Server is temporarily busy or restarting (HTTP ${res.status}). Please retry in a few seconds.`
      : `Request failed (${res.status})`;
    const msg = typeof data.message === 'string' && data.message.trim() ? data.message : fallbackMsg;
    throw new Error(msg);
  }
  return data as T;
}
