/**
 * A browser's signed-in state as a saved session (slice 4c; ADR 0005 §10h). Pure.
 *
 * After an approved sign-in, the browser worker captures the context's cookies and localStorage (Playwright's
 * storage state) and keeps ONLY what belongs to the login account's sites:
 *
 * - a cookie is kept when it would be sent to one of the sites: its domain IS a site's host (a host-only cookie),
 *   or it is a domain cookie (`.example.com`) whose domain a site's host falls under;
 * - a localStorage origin is kept when its canonical origin IS one of the sites.
 *
 * Everything else the browser picked up on the way (an identity provider on another domain, a tracker, a CDN) is
 * dropped — before sealing in the worker and again in the plane before storing. The result is the `session` kind's
 * material in its declared format, `storage-state-v1` (ADR 0005 §4.2), and back.
 */
import type { SessionAgent } from './session-agent';
import type { CanonicalOrigin } from '../canonical-request';
import type { SecretMaterialByKind, SessionCookie, SessionStorageEntry } from '../store/store-adapter';
import { parse as parseDomain } from 'tldts';
import { canonicalOriginOf } from '../normalize-origin';

/** Playwright's storage-state shape, as `context.storageState()` returns it and `setStorageState` takes it. */
export type BrowserStorageState = {
  readonly cookies: readonly {
    readonly name: string;
    readonly value: string;
    readonly domain: string;
    readonly path: string;
    /** Unix seconds; -1 for a session cookie. */
    readonly expires: number;
    readonly httpOnly: boolean;
    readonly secure: boolean;
    readonly sameSite: 'Strict' | 'Lax' | 'None';
  }[];
  readonly origins: readonly { readonly origin: string; readonly localStorage: readonly { readonly name: string; readonly value: string }[] }[];
};

export type SessionMaterial = SecretMaterialByKind['session'];

/**
 * A saved session larger than this is not a sign-in (a real one is a few KiB). The bound is what still fits one browser
 * control instruction once sealed: base64url (4/3) of the state, its envelope, then base64url again on the wire — about
 * 98 KiB, under the 128 KiB instruction cap.
 */
export const MAX_SESSION_STATE_BYTES = 48 * 1024;
const MAX_COOKIES = 300;

const hostsOf = (allowedOrigins: readonly string[]): readonly string[] =>
  allowedOrigins.flatMap((origin) => {
    try {
      return [new URL(origin).hostname.toLowerCase()];
    } catch {
      return [];
    }
  });

/** Would a browser send this cookie to one of the sites? */
export function cookieBelongsToSites({ domain, allowedOrigins }: { readonly domain: string; readonly allowedOrigins: readonly string[] }): boolean {
  const domainCookie = domain.startsWith('.');
  const bare = domain.replace(/^\./, '').toLowerCase();
  // A single label (`.com`) is a top-level domain, never a site's own cookie domain.
  if (bare.length === 0 || !bare.includes('.')) return false;
  return hostsOf(allowedOrigins).some((host) => host === bare || (domainCookie && host.endsWith(`.${bare}`)));
}

/**
 * The widest domain a cookie set by this host could be scoped to: its registrable domain (eTLD+1) by the Public
 * Suffix List, private suffixes included (`alice.github.io` is its own, as browsers treat it). A suffix the list does
 * not name takes its default rule (the last two labels), which is how Chromium scopes cookies there too. An IP address,
 * or a host with no registrable domain (`localhost`, a bare suffix), is only itself.
 */
const cookieScopeOf = (host: string): string => {
  const parsed = parseDomain(host, { allowPrivateDomains: true });
  return parsed.isIp === true || parsed.domain === null ? host : parsed.domain;
};

/**
 * Could two logins' sites share a cookie (review M1)? Yes if any of their hosts are equal, or are under one registrable
 * domain — `mail.example.com` and `calendar.example.com` share `.example.com`; `a.example.co.uk` and `b.example.co.uk`
 * share `.example.co.uk`; `alice.github.io` and `bob.github.io` share nothing. A browser signed in to one of them then
 * is never trusted to hold the other's sign-in as it was.
 */
export function sitesShareCookies({ a, b }: { readonly a: readonly string[]; readonly b: readonly string[] }): boolean {
  const scopes = new Set(hostsOf(a).map(cookieScopeOf));
  return hostsOf(b).some((host) => scopes.has(cookieScopeOf(host)));
}

const canonical = (origin: string): CanonicalOrigin | null => {
  try {
    const verdict = canonicalOriginOf(new URL(origin));
    return verdict.ok ? verdict.origin : null;
  } catch {
    return null;
  }
};

/** Only the sites' cookies and localStorage; what was dropped is counted, never kept. */
export function filterStorageStateToSites({ state, allowedOrigins }: { readonly state: BrowserStorageState; readonly allowedOrigins: readonly string[] }): {
  readonly state: BrowserStorageState;
  readonly droppedCookies: number;
  readonly droppedOrigins: number;
} {
  const cookies = state.cookies.filter((cookie) => cookieBelongsToSites({ domain: cookie.domain, allowedOrigins })).slice(0, MAX_COOKIES);
  const origins = state.origins.filter((entry) => {
    const origin = canonical(entry.origin);
    return origin !== null && allowedOrigins.includes(origin);
  });
  return { state: { cookies, origins }, droppedCookies: state.cookies.length - cookies.length, droppedOrigins: state.origins.length - origins.length };
}

/** Is this a storage state at all (the plane re-checks what the worker sealed)? */
export function isBrowserStorageState(value: unknown): value is BrowserStorageState {
  const state = value as Partial<BrowserStorageState> | null;
  if (typeof state !== 'object' || state === null || !Array.isArray(state.cookies) || !Array.isArray(state.origins)) return false;
  const cookiesOk = state.cookies.every(
    (cookie) =>
      typeof cookie === 'object' &&
      cookie !== null &&
      typeof cookie.name === 'string' &&
      typeof cookie.value === 'string' &&
      typeof cookie.domain === 'string' &&
      typeof cookie.path === 'string' &&
      typeof cookie.expires === 'number' &&
      typeof cookie.httpOnly === 'boolean' &&
      typeof cookie.secure === 'boolean' &&
      (cookie.sameSite === 'Strict' || cookie.sameSite === 'Lax' || cookie.sameSite === 'None'),
  );
  const originsOk = state.origins.every(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof entry.origin === 'string' &&
      Array.isArray(entry.localStorage) &&
      (entry.localStorage as readonly unknown[]).every((item) => typeof (item as { name?: unknown })?.name === 'string' && typeof (item as { value?: unknown }).value === 'string'),
  );
  return cookiesOk && originsOk;
}

/** The plane's stored form (`storage-state-v1`), bound to the person and agent it was captured for and when it stops working. */
export function toSessionMaterial({ state, boundUserId, boundAgent, notAfter }: { readonly state: BrowserStorageState; readonly boundUserId: string; readonly boundAgent: SessionAgent; readonly notAfter: number }): SessionMaterial {
  const cookies: SessionCookie[] = state.cookies.map((cookie) => ({
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    expires: cookie.expires < 0 ? null : cookie.expires,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
  }));
  const storage: SessionStorageEntry[] = state.origins.flatMap((entry) => {
    const origin = canonical(entry.origin);
    return origin === null ? [] : [{ origin, localStorage: entry.localStorage.map((item) => [item.name, item.value] as const), indexedDb: [] }];
  });
  return { format: 'storage-state-v1', cookies, storage, boundUserId, boundAgent, notAfter };
}

/** Back to what the browser takes. A canonical origin with the default port is written as the page's own origin. */
export function fromSessionMaterial(material: SessionMaterial): BrowserStorageState {
  return {
    cookies: material.cookies.map((cookie) => ({ ...cookie, expires: cookie.expires ?? -1 })),
    origins: (material.storage ?? []).map((entry) => ({
      origin: entry.origin.replace(/:443$/, ''),
      localStorage: entry.localStorage.map(([name, value]) => ({ name, value })),
    })),
  };
}

/** Playwright's own, mutable, cookie and storage shapes (`addCookies` takes the cookies): a copy, never the caller's state. */
export type WritableStorageState = {
  cookies: { name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean; sameSite: 'Strict' | 'Lax' | 'None' }[];
  origins: { origin: string; localStorage: { name: string; value: string }[] }[];
};

export function toWritableStorageState(state: BrowserStorageState): WritableStorageState {
  return {
    cookies: state.cookies.map((cookie) => ({ ...cookie })),
    origins: state.origins.map((entry) => ({ origin: entry.origin, localStorage: entry.localStorage.map((item) => ({ ...item })) })),
  };
}

/** Shorter than this is never a session token (too little entropy to authenticate anyone). */
const TOKEN_MIN_LENGTH = 6;
/** From this long, a token-shaped string counts even without digits (a long random value). */
const TOKEN_LONG_LENGTH = 32;
/** The characters tokens are made of (base64/base64url, hex, JWT dots, URI escapes): never spaces, `@`, quotes. */
const TOKEN_CHARSET = /^[A-Za-z0-9._~+/=%-]+$/;

/**
 * Is this stored value a token worth scrubbing? It must be TOKEN-SHAPED at every length: only token characters (so a
 * display name, an email address or a sentence never is), and either mixing letters with digits, or 32 characters or
 * more. Six characters at least. The short values a page also prints as text — `true`, `en`, `light`, `2024` — are
 * words or plain numbers and are left alone, as are long plain words; scrubbing them would shred ordinary text and,
 * for screenshots, refuse a picture of any page showing one.
 */
export function isSessionToken(value: string): boolean {
  if (value.length < TOKEN_MIN_LENGTH || !TOKEN_CHARSET.test(value)) return false;
  return (/[0-9]/.test(value) && /[A-Za-z]/.test(value)) || value.length >= TOKEN_LONG_LENGTH;
}

/** Every string leaf of a JSON value (a stored `{"access_token": "…"}` hides its token inside). */
const jsonLeaves = (value: unknown, depth = 0): readonly string[] => {
  if (depth > 8) return [];
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap((item) => jsonLeaves(item, depth + 1));
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap((item) => jsonLeaves(item, depth + 1));
  return [];
};

/** The value itself, its URI-decoded form, and — when it is JSON (raw or URI-encoded) — every string inside it. */
const spellingsOf = (value: string): readonly string[] => {
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // Not URI-encoded: the raw value stands.
  }
  const nested = [value, decoded].flatMap((text) => {
    if (!/^\s*[[{"]/.test(text)) return [];
    try {
      return jsonLeaves(JSON.parse(text));
    } catch {
      return [];
    }
  });
  return [value, decoded, ...nested];
};

/** The session's values worth scrubbing from what the browser returns: its tokens (`isSessionToken`), never short flags. */
export function sessionKnownValues(state: BrowserStorageState): readonly string[] {
  const values = [...state.cookies.map((cookie) => cookie.value), ...state.origins.flatMap((entry) => entry.localStorage.map((item) => item.value))];
  return [...new Set(values.flatMap(spellingsOf).filter(isSessionToken))];
}

/** Did the site set or change a cookie or a stored value between two reads of its state (a sign-in's positive sign)? */
export function siteStateChanged({ before, after }: { readonly before: BrowserStorageState; readonly after: BrowserStorageState }): boolean {
  const keys = (state: BrowserStorageState) => [
    ...state.cookies.map((cookie) => `c|${cookie.domain}|${cookie.path}|${cookie.name}|${cookie.value}`),
    ...state.origins.flatMap((entry) => entry.localStorage.map((item) => `s|${entry.origin}|${item.name}|${item.value}`)),
  ];
  const seen = new Set(keys(before));
  return keys(after).some((key) => !seen.has(key));
}

/** The serialized size the caps are counted in. */
export function storageStateBytes(state: BrowserStorageState): number {
  return new TextEncoder().encode(JSON.stringify(state)).byteLength;
}
