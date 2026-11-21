// Fetch wrapper used for every backend call.
// - base URL from VITE_API_URL, credentials: 'include' (refresh cookie)
// - Authorization: Bearer <accessToken>  — the token lives ONLY in memory (here + AuthProvider)
// - 401 TOKEN_EXPIRED / NO_TOKEN → POST /auth/refresh ONCE (one shared promise for parallel
//   requests) → retry the original request. Refresh fails → emits 'expired' (AuthProvider logs out).

export const API_BASE = (import.meta.env.VITE_API_URL || '/api').replace(/\/$/, ''); // empty → Vite proxy / same origin

export class ApiError extends Error {
  constructor(message, status = 0, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
  get code() {
    return this.details?.code;
  }
  /** Field errors from a 400: { email: 'Invalid email', ... } */
  get fieldErrors() {
    if (this.status !== 400 || !this.details || typeof this.details !== 'object') return {};
    const out = {};
    for (const [k, v] of Object.entries(this.details)) {
      if (k !== 'code' && v) out[k] = Array.isArray(v) ? v[0] : String(v);
    }
    return out;
  }
}

// ---------------------------------------------------------------- access token (memory only)
let accessToken = null;
export const getAccessToken = () => accessToken;
export const setAccessToken = (token) => {
  accessToken = token || null;
};

// ---------------------------------------------------------------- session events
const listeners = new Set();
/** AuthProvider listens: { type: 'refreshed', user, accessToken } | { type: 'expired' } */
export function onSessionEvent(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
const emit = (event) => listeners.forEach((fn) => fn(event));

const REFRESHABLE = new Set(['TOKEN_EXPIRED', 'NO_TOKEN']);
const SESSION_DEAD = new Set(['TOKEN_INVALID', 'REFRESH_INVALID']);

/**
 * @param fetchImpl  window.fetch, or the mock backend (same signature, returns a Response)
 * @param base       URL prefix
 */
export function createClient(fetchImpl, base = API_BASE) {
  let refreshing = null;

  async function send(path, { method = 'GET', body, form, auth = true, signal } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined && !form) headers['Content-Type'] = 'application/json';
    if (auth && accessToken) headers.Authorization = `Bearer ${accessToken}`;
    try {
      return await fetchImpl(`${base}${path}`, {
        method,
        headers,
        credentials: 'include',
        body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
        signal,
      });
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      throw new ApiError(`Can't reach the server (${base}). Is the backend running?`, 0, { code: 'NETWORK' });
    }
  }

  async function parse(res, responseType) {
    if (res.ok && responseType === 'blob') return res.blob();
    if (res.status === 204) return {};
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const fallback =
        res.status === 429 ? 'Too many tries — thodi der baad try karo' : `Request failed (${res.status})`;
      throw new ApiError(data.message || fallback, res.status, data.details);
    }
    return data;
  }

  function expire() {
    setAccessToken(null);
    emit({ type: 'expired' });
  }

  /** POST /auth/refresh. Parallel callers share one in-flight request. */
  function refreshSession() {
    if (!refreshing) {
      refreshing = (async () => {
        const res = await send('/auth/refresh', { method: 'POST', auth: false });
        const data = await parse(res);
        setAccessToken(data.accessToken);
        emit({ type: 'refreshed', user: data.user, accessToken: data.accessToken });
        return data;
      })().finally(() => {
        refreshing = null;
      });
    }
    return refreshing;
  }

  /**
   * request(path, { method, body, form, auth = true, responseType: 'json' | 'blob' })
   * auth: false → no Bearer header and no refresh/retry (login, signup, …)
   */
  async function request(path, opts = {}) {
    const tokenUsed = accessToken;
    const res = await send(path, opts);
    if (res.status !== 401 || opts.auth === false) return parse(res, opts.responseType);

    const data = await res
      .clone()
      .json()
      .catch(() => ({}));
    const code = data.details?.code;

    if (REFRESHABLE.has(code)) {
      // Another request already refreshed while this one was in flight → just retry with the new token
      const alreadyRefreshed = accessToken && accessToken !== tokenUsed && !refreshing;
      try {
        if (!alreadyRefreshed) await refreshSession();
      } catch (e) {
        if (e.status === 0) throw e; // offline: keep the session, just fail this call
        expire();
        throw new ApiError('Session khatam — dobara login karo', 401, { code: 'SESSION_EXPIRED' });
      }
      const retry = await send(path, opts);
      if (retry.status === 401) expire();
      return parse(retry, opts.responseType);
    }
    if (SESSION_DEAD.has(code)) expire();
    return parse(res, opts.responseType);
  }

  return { request, refreshSession };
}

export const httpClient = createClient((url, init) => fetch(url, init));
