/**
 * Slice 3 — the Google callback. Pinned: a state this browser did not start
 * (no or another binding cookie) is refused before the authority is called;
 * a cancelled consent says so; a good one hands the authority the code and
 * the PKCE verifier derived for THIS state, and clears the binding cookie.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockAuthority = vi.hoisted(() => ({ completeOAuthEnrollment: vi.fn() }));
vi.mock('./../account-authority-client', () => ({ getAccountAuthority: () => mockAuthority }));
vi.mock('@pagespace/lib/logging/logger-config', () => ({ loggers: { api: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } } }));
vi.mock('@pagespace/lib/audit/audit-log', () => ({ auditRequest: vi.fn() }));
vi.mock('@pagespace/lib/deployment-mode', () => ({ isOnPrem: () => false }));
vi.mock('@pagespace/lib/security/distributed-rate-limit', () => ({ checkDistributedRateLimit: async () => ({ allowed: true }) }));

import { handleAgentAccountGoogleCallback } from '../google-enrollment-callback';
import { codeVerifierFor, createEnrollmentState, ENROLLMENT_COOKIE } from '../google-enrollment-flow';

const SECRET = 'state-secret-for-tests-0123456789abcdef';
const input = { name: 'Agent Google', services: ['gmail.read'], ownership: 'dedicated' as const, acknowledged: false, autoApproveReads: true };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.OAUTH_STATE_SECRET = SECRET;
  process.env.WEB_APP_URL = 'https://pagespace.test';
});

const callback = (query: Record<string, string>, cookie?: string) =>
  handleAgentAccountGoogleCallback(new Request(`https://pagespace.test/api/integrations/google-calendar/callback?${new URLSearchParams(query).toString()}`, { headers: cookie === undefined ? {} : { cookie: `${ENROLLMENT_COOKIE}=${cookie}` } }));
const outcomeOf = (response: Response) => new URL(response.headers.get('location') ?? 'https://x').searchParams.get('agentAccount');

describe('handleAgentAccountGoogleCallback', () => {
  it('given a state another browser started, should refuse as expired without calling the authority', async () => {
    const { state } = createEnrollmentState({ secret: SECRET, userId: 'user_1', owner: { kind: 'user' }, input, returnTo: '/account/agent-accounts', now: Date.now() });
    const responses = [await callback({ state, code: 'c' }), await callback({ state, code: 'c' }, 'someone-elses-nonce')];
    expect({ outcomes: responses.map(outcomeOf), called: mockAuthority.completeOAuthEnrollment.mock.calls.length }).toEqual({ outcomes: ['expired', 'expired'], called: 0 });
  });

  it('given the person cancelled on Google, should say so', async () => {
    const { state, nonce } = createEnrollmentState({ secret: SECRET, userId: 'user_1', owner: { kind: 'user' }, input, returnTo: '/account/agent-accounts', now: Date.now() });
    expect(outcomeOf(await callback({ state, error: 'access_denied' }, nonce))).toBe('cancelled');
  });

  it('given a good code from the browser that started it, should hand the authority the code and THIS state\'s verifier, return to where it started and clear the cookie', async () => {
    mockAuthority.completeOAuthEnrollment.mockResolvedValue({ ok: true, account: { id: 'acct_1' }, email: 'agent@example.com' });
    const { state, nonce } = createEnrollmentState({ secret: SECRET, userId: 'user_1', owner: { kind: 'agent_page', agentPageId: 'page_a' }, input, returnTo: '/p/page_a?tab=settings', now: Date.now() });
    const response = await callback({ state, code: 'the-code' }, nonce);
    const call = mockAuthority.completeOAuthEnrollment.mock.calls[0]?.[0];
    const location = new URL(response.headers.get('location') ?? '');
    expect({
      path: `${location.pathname}?tab=${location.searchParams.get('tab')}`,
      outcome: location.searchParams.get('agentAccount'),
      code: call?.code,
      verifier: call?.codeVerifier === codeVerifierFor(SECRET, nonce),
      owner: call?.owner,
      actor: call?.actor?.userId,
      cleared: response.headers.get('set-cookie')?.includes(`${ENROLLMENT_COOKIE}=;`),
    }).toEqual({ path: '/p/page_a?tab=settings', outcome: 'connected', code: 'the-code', verifier: true, owner: { kind: 'agent_page', agentPageId: 'page_a' }, actor: 'user_1', cleared: true });
  });

  it('given a production server, should clear the cookie with the attributes it was set with', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    mockAuthority.completeOAuthEnrollment.mockResolvedValue({ ok: true, account: { id: 'acct_1' }, email: 'agent@example.com' });
    const { state, nonce } = createEnrollmentState({ secret: SECRET, userId: 'user_1', owner: { kind: 'user' }, input, returnTo: '/account/agent-accounts', now: Date.now() });
    const cleared = (await callback({ state, code: 'c' }, nonce)).headers.get('set-cookie') ?? '';
    vi.unstubAllEnvs();
    expect(cleared.startsWith(`${ENROLLMENT_COOKIE}=;`)).toBe(true);
    for (const attribute of [/; Path=\/(;|$)/, /; Max-Age=0/, /; Secure/, /; HttpOnly/, /; SameSite=lax/i]) expect(cleared).toMatch(attribute);
  });

  it('given Google refusing the code, should return its reason word', async () => {
    mockAuthority.completeOAuthEnrollment.mockResolvedValue({ ok: false, reason: 'provider_refused', detail: 'no_refresh_token' });
    const { state, nonce } = createEnrollmentState({ secret: SECRET, userId: 'user_1', owner: { kind: 'user' }, input, returnTo: '/account/agent-accounts', now: Date.now() });
    expect(outcomeOf(await callback({ state, code: 'c' }, nonce))).toBe('no_refresh_token');
  });

  it('binds recovery to the original account in signed state and the browser that started it', async () => {
    mockAuthority.completeOAuthEnrollment.mockResolvedValue({ ok: true, account: { id: 'legacy' }, email: 'agent@example.com' });
    const { state, nonce } = createEnrollmentState({
      secret: SECRET, userId: 'user_1', reconnectAccountId: 'legacy', returnTo: '/account/agent-accounts', now: Date.now(),
    });
    expect(outcomeOf(await callback({ state, code: 'code', reconnectAccountId: 'other' }, 'wrong'))).toBe('expired');
    expect(mockAuthority.completeOAuthEnrollment).not.toHaveBeenCalled();
    expect(outcomeOf(await callback({ state, code: 'code', reconnectAccountId: 'other' }, nonce))).toBe('connected');
    expect(mockAuthority.completeOAuthEnrollment).toHaveBeenCalledWith(expect.objectContaining({
      reconnectAccountId: 'legacy', actor: expect.objectContaining({ userId: 'user_1' }), codeVerifier: codeVerifierFor(SECRET, nonce),
    }));
  });

  it('given a state minted with a path that resolves to another site, or opened in a browser that did not start it, should return to this site only', async () => {
    mockAuthority.completeOAuthEnrollment.mockResolvedValue({ ok: true, account: { id: 'acct_1' }, email: 'a@example.com' });
    const location = async (returnTo: string, withCookie: boolean) => {
      const { state, nonce } = createEnrollmentState({ secret: SECRET, userId: 'user_1', owner: { kind: 'user' }, input, returnTo, now: Date.now() });
      const response = await callback({ state, code: 'c' }, withCookie ? nonce : undefined);
      const url = new URL(response.headers.get('location') ?? '');
      return `${url.origin}${url.pathname}`;
    };
    const actual = [await location('/\\evil.com', true), await location('/\t/evil.com', true), await location('/p/page_a', false), await location('/p/page_a', true)];
    expect(actual).toEqual(['https://pagespace.test/account/agent-accounts', 'https://pagespace.test/account/agent-accounts', 'https://pagespace.test/account/agent-accounts', 'https://pagespace.test/p/page_a']);
  });
});
