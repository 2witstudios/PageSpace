/**
 * Slice 4c — `browser_login`'s orchestration. Pinned here: a saved sign-in is reused before the password is ever
 * asked for; a refusal of the reuse (an approval to give) is answered as is — never a silent fall back to the
 * password; with none saved, or with usePassword, the password path runs and the sign-in is then saved by relaying
 * the browser's sealed capture; a failed save never fails the login; and nothing secret reaches the tool result.
 */
import { describe, it, expect, vi } from 'vitest';
import { runBrowserLogin, type BrowserLoginFlowInput } from '../browser-login-flow';
import type { AuthorizeCaller } from '@pagespace/lib/agent-accounts/authorize';
import type { RequestDigest } from '@pagespace/lib/agent-accounts/grant';
import type { CanonicalOrigin } from '@pagespace/lib/agent-accounts/canonical-request';

const SEALED = { v: 1 as const, epk: 'E'.repeat(43), iv: 'I'.repeat(16), ct: 'sealed-ciphertext-canary', tag: 'T'.repeat(22) };
const CAPTURED = { ...SEALED, ct: 'captured-ciphertext-canary' };
const PAGE = { tabId: 't1', url: 'https://shop.example/account', title: 'Account' };
const caller = { actorUserId: 'user_1', actingHumanUserId: 'user_1', sessionId: 'sess_1', agentPageId: 'page_a', conversationId: 'conv_1', runId: 'run_1', callerCeiling: { allowedDriveIds: [], originatingMcpTokenId: null } } as unknown as AuthorizeCaller;
const subject = { headline: 'Use the saved sign-in to shop.example', origin: 'https://shop.example:443' as CanonicalOrigin, operation: { class: 'write' as const, name: 'browser.session.restore' }, path: '/', query: [], headerNames: [], resources: [], bodySha256: 'x', bodyBytes: 0, login: { site: 'shop.example', username: null, saved: true } };

const fakes = () => {
  const client = {
    prepareFill: vi.fn(async () => ({ fillId: 'fill_0123456789abcdef', publicKey: 'K'.repeat(43) })),
    operate: vi.fn(async ({ operation }: { operation: { kind: string } }) => ({ ok: true as const, result: operation.kind === 'restore' ? { kind: 'restore' as const, page: PAGE, signInId: 'signin_restore_1' } : { kind: 'login' as const, page: PAGE, filled: { username: true, password: true, totp: false }, authenticated: true, signInId: 'signin_login_1' } })),
    captureSession: vi.fn(async () => CAPTURED),
  };
  const authority = {
    requestSessionRestore: vi.fn(async (): Promise<unknown> => ({ ok: false, reason: 'no_saved_session' })),
    requestBrowserLogin: vi.fn(async (): Promise<unknown> => ({ ok: true, sealed: SEALED, fillId: 'fill_0123456789abcdef', expiresAt: 1, origin: 'https://shop.example:443' })),
    invalidateRestoredSession: vi.fn(async () => true),
    saveBrowserSession: vi.fn(async ({ capture }: { capture: (target: { accountId: string; captureKey: { keyId: string; publicKey: string }; until: number }) => Promise<unknown> }): Promise<unknown> => {
      const sealed = await capture({ accountId: 'sess_row', captureKey: { keyId: 'ck_1', publicKey: 'P'.repeat(43) }, until: 77 });
      return sealed === null ? { ok: false, reason: 'browser_unavailable' } : { ok: true, sessionAccountId: 'sess_row', expiresAt: 77 };
    }),
  };
  const input = (over: Partial<BrowserLoginFlowInput<null>> = {}): BrowserLoginFlowInput<null> =>
    ({ client, authority, session: { sessionId: 'bws_1', machineId: 'm_1', allowedOrigins: null, billing: null }, agentId: 'agent_1', actor: { userId: 'user_1' }, caller, accountId: 'acct_login', origin: 'https://shop.example', ...over }) as unknown as BrowserLoginFlowInput<null>;
  return { client, authority, input };
};
const secretFree = (value: unknown) => !['sealed-ciphertext-canary', 'captured-ciphertext-canary', 'fill_0123456789abcdef', 'sess_row'].some((secret) => JSON.stringify(value).includes(secret));

describe('runBrowserLogin', () => {
  it('given a saved sign-in, should restore it and never ask for the password', async () => {
    const { client, authority, input } = fakes();
    authority.requestSessionRestore.mockResolvedValueOnce({ ok: true, sealed: SEALED, fillId: 'fill_0123456789abcdef', expiresAt: 1, origin: 'https://shop.example:443', sessionAccountId: 'sess_row', signedInUntil: 99 });
    const result = await runBrowserLogin(input());
    expect({ restored: result.ok && result.restored, operations: client.operate.mock.calls.map((call) => (call[0] as { operation: { kind: string } }).operation.kind), password: authority.requestBrowserLogin.mock.calls.length, saved: authority.saveBrowserSession.mock.calls.length, secretFree: secretFree(result) }).toEqual({
      restored: true,
      operations: ['restore'],
      password: 0,
      saved: 0,
      secretFree: true,
    });
  });

  it('given a reuse that needs approval, should answer it as is — never fall back to typing the password', async () => {
    const { authority, input } = fakes();
    authority.requestSessionRestore.mockResolvedValueOnce({ ok: false, reason: 'approval_required', digest: 'd' as RequestDigest, subject, stepUp: false, sessionAccountId: 'sess_row' });
    const result = await runBrowserLogin(input());
    expect({ error: result.ok ? 'ok' : result.error, card: !result.ok && 'approval' in result ? result.approval.accountId : null, password: authority.requestBrowserLogin.mock.calls.length }).toEqual({ error: 'approval_required', card: 'sess_row', password: 0 });
  });

  it('given no saved sign-in, should type the password, then save the sign-in by relaying the browser’s sealed capture for that site', async () => {
    const { client, authority, input } = fakes();
    const result = await runBrowserLogin(input());
    const capture = (client.captureSession.mock.calls as unknown as [{ accountId: string; origin: string; session: unknown; signInId: string; until: number }][])[0]![0];
    expect({ askedSaved: authority.requestSessionRestore.mock.calls.length, typed: authority.requestBrowserLogin.mock.calls.length, restored: result.ok && result.restored, until: result.ok ? result.signedInUntil : null, capture: { accountId: capture.accountId, origin: capture.origin, session: capture.session, signInId: capture.signInId, until: capture.until }, secretFree: secretFree(result) }).toEqual({
      askedSaved: 1,
      typed: 1,
      restored: false,
      until: 77,
      // The browser is told when the saved sign-in ends, so it does not stay signed in past it.
      capture: { accountId: 'sess_row', origin: 'https://shop.example:443', session: { sessionId: 'bws_1', machineId: 'm_1' }, signInId: 'signin_login_1', until: 77 },
      secretFree: true,
    });
  });

  it('given usePassword, should skip the saved sign-in; given a save that fails, should still report the login', async () => {
    const { authority, input } = fakes();
    authority.saveBrowserSession.mockRejectedValueOnce(new Error('plane down'));
    const result = await runBrowserLogin(input({ usePassword: true }));
    expect({ asked: authority.requestSessionRestore.mock.calls.length, ok: result.ok, until: result.ok ? result.signedInUntil : 'x' }).toEqual({ asked: 0, ok: true, until: null });
  });

  it('given a login the browser refused, should not try to save anything', async () => {
    const { client, authority, input } = fakes();
    client.operate.mockResolvedValueOnce({ ok: false, refusal: { reason: 'login-form-not-found', detail: 'no form' } } as never);
    const result = await runBrowserLogin(input());
    expect({ error: result.ok ? 'ok' : result.error, saved: authority.saveBrowserSession.mock.calls.length }).toEqual({ error: 'login-form-not-found', saved: 0 });
  });

  it('given a login the browser did not see take effect (no sign-in id), should report it and save nothing', async () => {
    const { client, authority, input } = fakes();
    client.operate.mockResolvedValueOnce({ ok: true, result: { kind: 'login', page: PAGE, filled: { username: true, password: true, totp: false }, authenticated: false } } as never);
    const result = await runBrowserLogin(input());
    expect({ ok: result.ok, until: result.ok ? result.signedInUntil : 'x', saved: authority.saveBrowserSession.mock.calls.length }).toEqual({ ok: true, until: null, saved: 0 });
  });

  it('given a saved sign-in the site no longer accepts, should sign it out and take the password path (with its own approval)', async () => {
    const { client, authority, input } = fakes();
    authority.requestSessionRestore.mockResolvedValueOnce({ ok: true, sealed: SEALED, fillId: 'fill_0123456789abcdef', expiresAt: 1, origin: 'https://shop.example:443', sessionAccountId: 'sess_row', signedInUntil: 99 });
    client.operate.mockResolvedValueOnce({ ok: false, refusal: { reason: 'signed-out', detail: 'asked to sign in again' } } as never);
    authority.requestBrowserLogin.mockResolvedValueOnce({ ok: false, reason: 'approval_required', digest: 'd' as RequestDigest, subject: { ...subject, login: { site: 'shop.example', username: null } }, stepUp: true });
    const result = await runBrowserLogin(input());
    expect(authority.invalidateRestoredSession).toHaveBeenCalledWith(expect.objectContaining({ caller, sessionAccountId: 'sess_row' }));
    expect({ signedOut: authority.invalidateRestoredSession.mock.calls.length, typedAsked: authority.requestBrowserLogin.mock.calls.length, error: result.ok ? 'ok' : result.error, stepUp: !result.ok && 'approval' in result ? result.approval.stepUp : null }).toEqual({ signedOut: 1, typedAsked: 1, error: 'approval_required', stepUp: true });
  });

  it('given a saved sign-in the site rejects and a sign-out that fails, should stop there — never type the password while it stays restorable', async () => {
    const { client, authority, input } = fakes();
    authority.requestSessionRestore.mockResolvedValueOnce({ ok: true, sealed: SEALED, fillId: 'fill_0123456789abcdef', expiresAt: 1, origin: 'https://shop.example:443', sessionAccountId: 'sess_row', signedInUntil: 99 });
    client.operate.mockResolvedValueOnce({ ok: false, refusal: { reason: 'signed-out', detail: 'asked to sign in again' } } as never);
    authority.invalidateRestoredSession.mockRejectedValueOnce(new Error('db down'));
    const result = await runBrowserLogin(input());
    expect({ error: result.ok ? 'ok' : result.error, typedAsked: authority.requestBrowserLogin.mock.calls.length }).toEqual({ error: 'sign_out_failed', typedAsked: 0 });
  });
});
