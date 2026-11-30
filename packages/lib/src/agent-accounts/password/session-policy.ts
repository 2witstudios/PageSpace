/**
 * Saved sign-ins (slice 4c; ADR 0004 §3.4 amendment, ADR 0005 §10h). Pure.
 *
 * A website login's person-facing settings for the sessions its approved sign-ins leave behind:
 * - `maxAgeDays` (default 7; 0 = never save one; at most 90): how long a saved sign-in is offered;
 * - `reuseWithoutAsking`: a standing approval for REUSING it, for exactly that lifetime;
 * - `allowScheduled`: unattended runs (schedules, workflows) the person starts may reuse it — a delegation, which
 *   needs the standing approval (an unattended run cannot answer a prompt).
 *
 * Reusing a saved session is ONE operation, `write/browser.session.restore`: it acts on the site as the account, but
 * it exposes no credential — the password is never typed and the cookies never leave the plane or the isolated
 * browser — so, unlike typing the password (`privilege/browser.login`, never standing), it MAY be covered by a
 * bounded standing approval. The request is canonicalized like a login (method `navigate`, the site, and the run it
 * is for), so a one-off approval reuses it only in the conversation it was given in.
 */
import type { AccountApprovalPolicy } from '../approval';
import type { CanonicalOrigin, CanonicalRequest } from '../canonical-request';
import type { HashBytes, OperationRef, UserId } from '../grant';
import { canonicalJson } from '../canonical-json';
import { normalizeOrigin } from '../normalize-origin';
import type { BrowserLoginRun } from './browser-login';

export const SESSION_RESTORE_OPERATION: OperationRef = { class: 'write', name: 'browser.session.restore' };

export type SessionPolicy = { readonly maxAgeDays: number; readonly reuseWithoutAsking: boolean; readonly allowScheduled: boolean };

export const DEFAULT_SESSION_POLICY: SessionPolicy = Object.freeze({ maxAgeDays: 7, reuseWithoutAsking: false, allowScheduled: false });
export const MAX_SESSION_AGE_DAYS = 90;
const DAY_MS = 24 * 60 * 60_000;
export const SESSION_RESTORE_LIMITS = { maxUsesPerHour: 60, maxBytesOut: 1024 * 1024, maxConcurrent: 2 } as const;

/** The stored settings, or the defaults for anything that is not exactly a policy. */
export function sessionPolicyOf(stored: unknown): SessionPolicy {
  const value = stored as Partial<SessionPolicy> | null;
  if (typeof value !== 'object' || value === null) return DEFAULT_SESSION_POLICY;
  const age = value.maxAgeDays;
  if (typeof age !== 'number' || !Number.isInteger(age) || age < 0 || age > MAX_SESSION_AGE_DAYS) return DEFAULT_SESSION_POLICY;
  const reuse = value.reuseWithoutAsking === true;
  return { maxAgeDays: age, reuseWithoutAsking: reuse, allowScheduled: reuse && value.allowScheduled === true };
}

/**
 * Who set the stored settings (review L2): the person who stepped up to turn on "reuse without asking" or "scheduled
 * runs". A saved sign-in's standing approval names them as its approver; a delegation is minted only for their own
 * sign-ins. Null when the settings were never set (the defaults: nothing standing).
 */
export function sessionPolicySetterOf(stored: unknown): string | null {
  const value = stored as { readonly setByUserId?: unknown } | null;
  return typeof value === 'object' && value !== null && typeof value.setByUserId === 'string' && value.setByUserId.length > 0 ? value.setByUserId : null;
}

/** What is stored for a login: its settings and who set them (null: nobody has stepped up for them yet). */
export const storedSessionPolicy = ({ policy, setByUserId }: { readonly policy: SessionPolicy; readonly setByUserId: string | null }) => (setByUserId === null ? { ...policy } : { ...policy, setByUserId });

export type SessionPolicyEditVerdict =
  | { readonly ok: true; readonly policy: SessionPolicy; readonly widens: boolean }
  | { readonly ok: false; readonly reason: 'max_age_invalid' | 'scheduled_needs_reuse' };

/** An edit, and whether it lets the agent do more (a longer life, reuse without asking, unattended reuse) — that needs step-up. */
export function decideSessionPolicyEdit({ current, next }: { readonly current: SessionPolicy; readonly next: SessionPolicy }): SessionPolicyEditVerdict {
  if (!Number.isInteger(next.maxAgeDays) || next.maxAgeDays < 0 || next.maxAgeDays > MAX_SESSION_AGE_DAYS) return { ok: false, reason: 'max_age_invalid' };
  if (next.allowScheduled === true && next.reuseWithoutAsking !== true) return { ok: false, reason: 'scheduled_needs_reuse' };
  const policy: SessionPolicy = { maxAgeDays: next.maxAgeDays, reuseWithoutAsking: next.reuseWithoutAsking === true, allowScheduled: next.allowScheduled === true };
  const widens = policy.maxAgeDays > current.maxAgeDays || (policy.reuseWithoutAsking && !current.reuseWithoutAsking) || (policy.allowScheduled && !current.allowScheduled);
  return { ok: true, policy, widens };
}

/** When a sign-in captured now stops being offered; null = this login keeps none. */
export function sessionExpiresAt({ policy, now }: { readonly policy: SessionPolicy; readonly now: number }): number | null {
  return policy.maxAgeDays === 0 ? null : now + policy.maxAgeDays * DAY_MS;
}

/** The standing approval a saved sign-in carries when its person chose "reuse without asking": its sites, its life. */
export function sessionApprovalPolicyFor({ allowedOrigins, until, approver }: { readonly allowedOrigins: readonly CanonicalOrigin[]; readonly until: number; readonly approver: UserId }): AccountApprovalPolicy {
  return {
    scope: { origins: [...allowedOrigins], operations: [{ ...SESSION_RESTORE_OPERATION }], resources: [] },
    trigger: 'irreversible_only',
    duration: { until },
    limits: { ...SESSION_RESTORE_LIMITS },
    approver,
  };
}

export function sessionRestoreBody({ origin, run }: { readonly origin: CanonicalOrigin; readonly run: BrowserLoginRun }): Uint8Array {
  return new TextEncoder().encode(canonicalJson({ restore: origin, human: run.human, agentPageId: run.agentPageId, conversationId: run.conversationId }));
}

export type SessionRestoreVerdict = { readonly ok: true; readonly canonical: CanonicalRequest } | { readonly ok: false; readonly reason: 'origin_invalid' | 'origin_not_allowed' };

export function canonicalizeSessionRestore({ origin, allowedOrigins, run, sha256 }: { readonly origin: string; readonly allowedOrigins: readonly string[]; readonly run: BrowserLoginRun; readonly sha256: HashBytes }): SessionRestoreVerdict {
  const verdict = normalizeOrigin({ raw: origin });
  if (!verdict.ok) return { ok: false, reason: 'origin_invalid' };
  if (!allowedOrigins.includes(verdict.origin)) return { ok: false, reason: 'origin_not_allowed' };
  return {
    ok: true,
    canonical: {
      channel: 'browser-worker',
      method: 'navigate',
      origin: verdict.origin,
      path: '/',
      query: [],
      headers: [],
      bodySha256: sha256(sessionRestoreBody({ origin: verdict.origin, run })),
      resources: [],
      operation: SESSION_RESTORE_OPERATION,
    },
  };
}
