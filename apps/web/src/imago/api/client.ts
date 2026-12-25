// Imago's one way to call apps/web's API from the browser.
//
// Imago is served same-origin with apps/web (the edge in production, the
// /api rewrite under next dev), so the session cookie rides along with
// same-origin credentials and no token is ever handled here. Mutations carry
// web's CSRF token, fetched once from /api/auth/csrf and cached; a 403 for a
// stale or missing token refetches it once and retries once. A 401 means the
// session cookie is gone: the client first refreshes the session in place from
// the device's credentials (the Keychain on iOS, the device token on the web,
// as auth-fetch does), which sets a new cookie, and retries once.
// Only when that cannot recover the session does the page leave for
// sign-in (and come back to the imago path it was on), so an expired cookie no
// longer throws away an unsent message or an unsaved edit.
//
// Paths are root-relative on purpose: fetch() does not add imago's basePath,
// so `/api/drives` is web's route, not `/d/api/drives`.

import { useAuthStore } from '@/stores/useAuthStore';
import { SIGN_IN_PATH, signInLocation } from '@/imago/lib/auth/sign-in-url';
import { isCleaningUpSignOut, isSigningOut } from '@/lib/auth/resolve-signin-next';
import { imagoPathAt } from '@pagespace/lib/imago/imago-routes';
import { refreshBrowserSession } from '@/imago/lib/auth/refresh-session';
import {
  ApiError,
  INVALID_RESPONSE,
  apiErrorFrom,
  csrfTokenOf,
  isCsrfRejection,
} from './errors';

/** apps/web's CSRF token route (apps/web/src/app/api/auth/csrf/route.ts). */
export const CSRF_ENDPOINT = '/api/auth/csrf';

export const CSRF_HEADER = 'X-CSRF-Token';

const MUTATING_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export type ApiClientIO = {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  /** A full-page navigation: sign-in is outside imago's router. */
  navigate: (url: string) => void;
  /** Where the browser is now; `pathname` includes imago's basePath. */
  location: () => { pathname: string };
  /**
   * Mint a new session from the device's stored credentials; true when a new
   * session cookie is now set. Called once per wave of 401s, never twice for
   * one request.
   */
  refreshSession: () => Promise<boolean>;
};

export type ApiRequestInit = {
  method?: string;
  /** Sent as the JSON request body. */
  json?: unknown;
  /** Sent as a multipart body (an upload); the browser sets its boundary. Not with `json`. */
  form?: FormData;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /**
   * What a 401 does. 'recover' (the default) refreshes the session and
   * retries once, then leaves for sign-in. 'fail' only rejects: for a caller
   * that is itself ending the session (sign-out), where a refresh would mint
   * the session it is about to revoke.
   */
  onUnauthorized?: 'recover' | 'fail';
};

export type ApiClient = {
  /** Resolves with the parsed JSON body (null for an empty one); rejects with ApiError. */
  apiFetch: <T = unknown>(path: string, init?: ApiRequestInit) => Promise<T>;
  /**
   * The same request (credentials, CSRF, refresh or sign-in on 401, ApiError), resolving
   * with the 2xx response's body unread, for a caller that streams it.
   */
  apiStream: (path: string, init?: ApiRequestInit) => Promise<Response>;
};

// Root-relative and nothing else: an absolute or protocol-relative URL would
// carry the CSRF token to another origin.
const assertRootRelative = (path: string): void => {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
    throw new TypeError(`imago API paths must be root-relative, got "${path}"`);
  }
};

/** The body as JSON; `undefined` when it is not JSON, null when it is empty. */
const readJson = async (response: Response): Promise<unknown> => {
  const text = await response.text();
  if (text.length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

/** The CSRF fetch found no session: request() decides between refresh and sign-in. */
class SessionLost extends Error {
  constructor(readonly body: unknown) {
    super('No session');
  }
}

export function createApiClient(io: ApiClientIO): ApiClient {
  let csrfToken: string | null = null;
  let csrfInFlight: Promise<string> | null = null;
  let leaving = false;
  let refreshInFlight: Promise<boolean> | null = null;

  /**
   * Leave for sign-in, once however many requests fail. Not while a sign-out cleans up: that is what
   * ended the session, and it goes to a plain sign-in when it is done. Safari keeps the first
   * address a page leaves for, so one with a way back, set from here, would win over that. After it,
   * plain as well: the person may have stayed for unsaved text, but they did sign out.
   */
  const leaveForSignIn = (): void => {
    if (leaving || isCleaningUpSignOut()) return;
    leaving = true;
    if (isSigningOut()) return io.navigate(SIGN_IN_PATH);
    const { pathname } = io.location();
    io.navigate(signInLocation(imagoPathAt(pathname)));
  };

  // One refresh at a time, shared by every request that met a 401 while it
  // ran. A refresh that throws has not recovered anything. Once the page is
  // leaving, nothing refreshes: the user is already on their way to sign-in. Nor while they sign
  // out: a new session would outlive the one being ended.
  const refreshSession = (): Promise<boolean> => {
    if (leaving || isSigningOut()) return Promise.resolve(false);
    if (!refreshInFlight) {
      refreshInFlight = io
        .refreshSession()
        .catch(() => false)
        .finally(() => {
          refreshInFlight = null;
        });
    }
    return refreshInFlight;
  };

  const fetchCsrfToken = async (): Promise<string> => {
    const response = await io.fetch(CSRF_ENDPOINT, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    });
    const body = await readJson(response);
    if (response.status === 401) throw new SessionLost(body);
    if (!response.ok) throw apiErrorFrom(response.status, body ?? null);
    const token = csrfTokenOf(body);
    if (!token) {
      throw new ApiError({
        status: response.status,
        code: INVALID_RESPONSE,
        message: 'CSRF response carried no token',
      });
    }
    return token;
  };

  // One fetch at a time, shared by every caller waiting on it. A failure is
  // not cached: the next mutation asks again.
  const csrf = (refresh: boolean): Promise<string> => {
    if (csrfToken && !refresh) return Promise.resolve(csrfToken);
    if (!csrfInFlight) {
      csrfInFlight = fetchCsrfToken()
        .then((token) => {
          csrfToken = token;
          return token;
        })
        .finally(() => {
          csrfInFlight = null;
        });
    }
    return csrfInFlight;
  };

  /** A response, and its body when deciding on a CSRF retry already read it. */
  type Exchange = { readonly response: Response; readonly read?: { readonly body: unknown } };

  /** A 401, from the request itself or from the CSRF fetch before it. */
  type Unauthorized = { readonly unauthorized: { readonly body: unknown } };

  // Sends the request (with the CSRF token for a mutation, retried once on a
  // CSRF 403) and leaves a body it did not need to read unread, so a stream
  // reaches its reader untouched.
  const exchange = async (path: string, init: ApiRequestInit): Promise<Exchange> => {
    assertRootRelative(path);
    const method = (init.method ?? 'GET').toUpperCase();
    const mutating = MUTATING_METHODS.has(method);
    const json = init.json === undefined ? undefined : JSON.stringify(init.json);
    const body = json ?? init.form;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(json === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...init.headers,
    };

    const send = (token: string | null): Promise<Response> =>
      io.fetch(path, {
        method,
        body,
        signal: init.signal,
        credentials: 'same-origin',
        headers: token ? { ...headers, [CSRF_HEADER]: token } : headers,
      });

    const response = await send(mutating ? await csrf(false) : null);
    if (!mutating || response.status !== 403) return { response };
    const rejected = await readJson(response);
    if (!isCsrfRejection(response.status, rejected)) return { response, read: { body: rejected } };
    return { response: await send(await csrf(true)) };
  };

  /** One exchange, with a 401 (the request's or the CSRF fetch's) separated out. */
  const attempt = async (path: string, init: ApiRequestInit): Promise<Exchange | Unauthorized> => {
    let sent: Exchange;
    try {
      sent = await exchange(path, init);
    } catch (error) {
      if (error instanceof SessionLost) return { unauthorized: { body: error.body } };
      throw error;
    }
    if (sent.response.status !== 401) return sent;
    return { unauthorized: { body: sent.read ? sent.read.body : await readJson(sent.response) } };
  };

  // A 401: refresh the session in place and retry once with a CSRF token
  // minted for the new session; only when that fails, leave for sign-in.
  const request = async (path: string, init: ApiRequestInit): Promise<Exchange> => {
    const first = await attempt(path, init);
    if (!('unauthorized' in first)) return first;
    csrfToken = null;
    if (init.onUnauthorized === 'fail') throw apiErrorFrom(401, first.unauthorized.body);
    const second = (await refreshSession()) ? await attempt(path, init) : first;
    if (!('unauthorized' in second)) return second;
    csrfToken = null;
    leaveForSignIn();
    throw apiErrorFrom(401, second.unauthorized.body);
  };

  /** The error for a non-2xx exchange (never a 401: request() handles those). */
  const failureOf = async ({ response, read }: Exchange): Promise<ApiError> => {
    const body = read ? read.body : await readJson(response);
    return apiErrorFrom(response.status, body ?? null);
  };

  const apiFetch = async <T,>(path: string, init: ApiRequestInit = {}): Promise<T> => {
    const sent = await request(path, init);
    if (!sent.response.ok) throw await failureOf(sent);
    const parsed = await readJson(sent.response);
    if (parsed === undefined) {
      throw new ApiError({
        status: sent.response.status,
        code: INVALID_RESPONSE,
        message: 'Response was not valid JSON',
      });
    }
    return parsed as T;
  };

  const apiStream = async (path: string, init: ApiRequestInit = {}): Promise<Response> => {
    const sent = await request(path, init);
    if (!sent.response.ok) throw await failureOf(sent);
    return sent.response;
  };

  return { apiFetch, apiStream };
}

let browserClient: ApiClient | null = null;

/** The page's client, created on first use so server rendering never touches window. */
export function getBrowserApiClient(): ApiClient {
  browserClient ??= createApiClient({
    fetch: (input, init) => window.fetch(input, init),
    // Only ever for sign-in, once the session is gone.
    navigate: (url) => {
      useAuthStore.getState().endSession();
      window.location.assign(url);
    },
    location: () => ({ pathname: window.location.pathname }),
    refreshSession: refreshBrowserSession,
  });
  return browserClient;
}
