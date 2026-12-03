/**
 * `browser_login`'s orchestration (slices 4 and 4c), with its two collaborators injected: the account authority (which
 * decides, and gets the plane to seal) and the browser session client (which hands out one-time keys, runs the
 * operation and captures). This process only ever relays sealed blobs it cannot open.
 *
 * 1. Unless asked to type the password, a saved sign-in of THIS person is reused (`requestSessionRestore` → `restore`).
 *    A refusal other than "there is none" (an approval to ask for, a revoked login) is answered as is — it never
 *    silently falls back to typing the password, which needs its own, stronger approval. A saved sign-in the SITE no
 *    longer accepts (`signed-out`) is signed out, and the password path follows — asking for its own approval.
 * 2. Otherwise the password is typed (`requestBrowserLogin` → `login`). Only a sign-in the browser saw take effect
 *    (it reports a `signInId`) is saved for this person (`saveBrowserSession`, the browser sealing exactly that
 *    sign-in for the plane). A failure to save never fails the login.
 */
import type { BrowserSessionClient } from '@pagespace/browser-worker/browser-session-client';
import type { AccountAuthority } from '@pagespace/lib/agent-accounts/account-authority-executor';
import type { AuthorizeCaller } from '@pagespace/lib/agent-accounts/authorize';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { toBrowserLoginToolResult, toSessionRestoreToolResult, type BrowserLoginOutcome, type BrowserLoginToolResult, type SessionRestoreOutcome } from '@pagespace/lib/agent-accounts/password/to-browser-login-tool-result';

export type BrowserLoginFlowInput<B> = {
  readonly client: Pick<BrowserSessionClient<B>, 'prepareFill' | 'operate' | 'captureSession'>;
  readonly authority: Pick<AccountAuthority, 'requestSessionRestore' | 'requestBrowserLogin' | 'saveBrowserSession' | 'invalidateRestoredSession'>;
  readonly session: { readonly sessionId: string; readonly machineId: string; readonly allowedOrigins: null; readonly billing: B };
  readonly agentId: string;
  readonly actor: AccessActor;
  readonly caller: AuthorizeCaller;
  readonly accountId: string;
  readonly origin: string;
  readonly usePassword?: boolean;
};

export async function runBrowserLogin<B>({ client, authority, session, agentId, actor, caller, accountId, origin, usePassword }: BrowserLoginFlowInput<B>): Promise<BrowserLoginToolResult> {
  const prepareSeal = () => client.prepareFill({ session, agentId });

  if (usePassword !== true) {
    const restored = await authority.requestSessionRestore({ actor, caller, loginAccountId: accountId, origin, prepareSeal });
    if (restored.ok) {
      const response = await client.operate({ session, agentId, operation: { kind: 'restore', fillId: restored.fillId, sealed: restored.sealed } });
      const browser: SessionRestoreOutcome = !response.ok
        ? { ok: false, reason: response.refusal.reason, detail: response.refusal.detail }
        : response.result.kind === 'restore'
          ? { ok: true, page: response.result.page }
          : { ok: false, reason: 'operation-failed', detail: 'The browser answered with something other than a restore.' };
      if (browser.ok || browser.reason !== 'signed-out') return toSessionRestoreToolResult({ accountId, authority: restored, browser });
      // The site no longer accepts it: it is signed out, and the password is the way in (with its own approval). If the
      // sign-out itself fails, nothing more happens: the rejected session must not stay restorable while the password
      // path runs, so the agent is told to try again. (A login that is gone has no restorable session either.)
      const invalidated = await authority.invalidateRestoredSession({
        actor, caller, loginAccountId: accountId, sessionAccountId: restored.sessionAccountId,
      }).catch(() => false);
      if (!invalidated) {
        return { ok: false, accountId, error: 'sign_out_failed', message: 'The site no longer accepts the saved sign-in, and it could not be signed out just now. Nothing was typed. Try browser_login again shortly.' };
      }
    } else if (restored.reason !== 'no_saved_session') return toSessionRestoreToolResult({ accountId, authority: restored, browser: null });
  }

  const authorized = await authority.requestBrowserLogin({ actor, caller, accountId, origin, prepareSeal });
  if (!authorized.ok) return toBrowserLoginToolResult({ accountId, authority: authorized, browser: null });
  const response = await client.operate({ session, agentId, operation: { kind: 'login', fillId: authorized.fillId, sealed: authorized.sealed } });
  const browser: BrowserLoginOutcome = !response.ok
    ? { ok: false, reason: response.refusal.reason, detail: response.refusal.detail }
    : response.result.kind === 'login'
      ? { ok: true, page: response.result.page, filled: response.result.filled }
      : { ok: false, reason: 'operation-failed', detail: 'The browser answered with something other than a login.' };
  // Only a sign-in the browser saw take effect, and exactly that one, is saved.
  const signInId = response.ok && response.result.kind === 'login' ? (response.result.signInId ?? null) : null;
  const saved = browser.ok && signInId !== null
    ? await authority
        .saveBrowserSession({
          actor,
          caller,
          loginAccountId: accountId,
          capture: ({ accountId: sessionAccountId, captureKey, until }) =>
            client.captureSession({ session: { sessionId: session.sessionId, machineId: session.machineId }, agentId, accountId: sessionAccountId, origin: authorized.origin, signInId, captureKey, until }),
        })
        .catch(() => null)
    : null;
  return toBrowserLoginToolResult({ accountId, authority: authorized, browser, saved });
}
