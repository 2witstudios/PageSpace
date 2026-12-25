/**
 * Auth-exchange CSRF / session-fixation binding (security finding L9).
 *
 * The `pagespace://auth-exchange?code=...` deep link previously adopted any
 * code with no proof that THIS app instance started the login. Any local app or
 * web page could drive the desktop into an attacker-supplied session.
 *
 * This module binds the exchange to an app-instance auth flow:
 *  - `beginAuthExchangeFlow()` is called at the start of a desktop-initiated
 *    login (the renderer / open-external handoff). It records a single-use,
 *    TTL-bounded random `state`.
 *  - `verifyAuthExchangeState` / `evaluateAuthExchangeBinding` are PURE decision
 *    helpers (exhaustively unit-tested) that decide whether an incoming deep
 *    link may proceed.
 *  - The deep-link handler consumes the stored state and rejects exchanges that
 *    arrive with no flow in progress (the unsolicited-CSRF case) or with a
 *    non-matching state.
 */

import { randomBytes } from 'node:crypto';

/** How long a begun auth flow stays valid (ms). Exceeds the 5-minute server
 * exchange-code TTL so a legitimately slow login is not rejected. */
export const AUTH_EXCHANGE_STATE_TTL_MS = 10 * 60 * 1000;

interface PendingAuthExchange {
  state: string;
  expiresAt: number;
  /**
   * Whether the return deep link MUST carry this exact state. OAuth sign-ins
   * begun by a shell that forwards the state to the server set this; magic-link
   * and passkey returns come back from the external browser with no state, so
   * their flows leave it false and are accepted on the in-progress gate alone.
   */
  required: boolean;
  /**
   * Set when a bound OAuth flow is begun and cleared by the OAuth `openExternal`
   * that follows it, so that open does not replace the state the renderer just
   * recorded. Any other `openExternal` (passkey) begins a fresh flow instead.
   */
  awaitingOpen: boolean;
}

let pending: PendingAuthExchange | null = null;

/** Generate a high-entropy, opaque state value. */
export function generateAuthExchangeState(): string {
  return randomBytes(32).toString('hex');
}

/**
 * PURE. Constant-length-ish equality of two state values. Both must be present,
 * equal-length, non-empty strings. Returns false for any null/empty/mismatch.
 */
export function verifyAuthExchangeState(
  received: string | null | undefined,
  expected: string | null | undefined,
): boolean {
  if (typeof received !== 'string' || typeof expected !== 'string') return false;
  if (received.length === 0 || expected.length === 0) return false;
  if (received.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < received.length; i++) {
    diff |= received.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

export interface AuthExchangeDecision {
  accepted: boolean;
  reason:
    | 'no-flow-in-progress'
    | 'flow-in-progress-no-state'
    | 'state-required-missing'
    | 'state-match'
    | 'state-mismatch';
}

/**
 * PURE. Decide whether an auth-exchange deep link may proceed.
 *
 * - No flow in progress (expected is null): REJECT — closes the unsolicited
 *   drive-by CSRF / session-fixation case.
 * - Flow in progress, deep link carries a state: ACCEPT iff it matches.
 * - Flow in progress, deep link carries no state:
 *     - the flow requires a state (OAuth from a shell that forwards it): REJECT,
 *       so only the forwarded state completes it.
 *     - otherwise (magic-link / passkey returns from the external browser, which
 *       carry none): ACCEPT on the in-progress gate.
 */
export function evaluateAuthExchangeBinding(
  received: string | null | undefined,
  expected: string | null | undefined,
  options: { requireState?: boolean } = {},
): AuthExchangeDecision {
  if (typeof expected !== 'string' || expected.length === 0) {
    return { accepted: false, reason: 'no-flow-in-progress' };
  }
  if (received === null || received === undefined || received === '') {
    return options.requireState
      ? { accepted: false, reason: 'state-required-missing' }
      : { accepted: true, reason: 'flow-in-progress-no-state' };
  }
  return verifyAuthExchangeState(received, expected)
    ? { accepted: true, reason: 'state-match' }
    : { accepted: false, reason: 'state-mismatch' };
}

/**
 * Begin a desktop-initiated auth flow whose return need not carry a state (the
 * magic-link and passkey returns come back from the external browser with
 * none). Records a fresh single-use state with a TTL.
 */
export function beginAuthExchangeFlow(now: number = Date.now()): string {
  const state = generateAuthExchangeState();
  pending = { state, expiresAt: now + AUTH_EXCHANGE_STATE_TTL_MS, required: false, awaitingOpen: false };
  return state;
}

/**
 * Begin an OAuth flow whose return MUST carry this exact state. Called by the
 * renderer (which forwards the state to the server) immediately before the
 * `openExternal` that opens the provider; that open preserves this state rather
 * than replacing it (see {@link consumeAwaitingOpen}).
 */
export function beginBoundExchangeFlow(now: number = Date.now()): string {
  const state = generateAuthExchangeState();
  pending = { state, expiresAt: now + AUTH_EXCHANGE_STATE_TTL_MS, required: true, awaitingOpen: true };
  return state;
}

/**
 * If a bound flow is in progress and awaiting its OAuth open, clear the
 * awaiting-open mark and report true, so the caller keeps that state. Returns
 * false (begin a fresh flow instead) when none is awaiting or it has expired.
 */
export function consumeAwaitingOpen(now: number = Date.now()): boolean {
  if (!pending) return false;
  if (now >= pending.expiresAt) {
    pending = null;
    return false;
  }
  if (!pending.awaitingOpen) return false;
  pending.awaitingOpen = false;
  return true;
}

/** Read the currently-expected state, or null if none / expired. */
export function peekAuthExchangeState(now: number = Date.now()): string | null {
  return peekAuthExchange(now)?.state ?? null;
}

/** Read the in-progress flow (state + whether a return must carry it), or null. */
export function peekAuthExchange(
  now: number = Date.now(),
): { state: string; required: boolean } | null {
  if (!pending) return null;
  if (now >= pending.expiresAt) {
    pending = null;
    return null;
  }
  return { state: pending.state, required: pending.required };
}

/** Clear any in-progress flow (single-use consumption / explicit reset). */
export function clearAuthExchangeState(): void {
  pending = null;
}
