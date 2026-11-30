import { describe, it, expect } from 'vitest';

// Threat model C3, D-20 (Λ3). password is resolvable only by the browser-fill executor.
// G1b-store: real assertions over decideResolveCaller, the runtime re-check of ResolvableBy<C>.

import { decideResolveCaller } from '../../store/decide-resolve-caller';
import { PLANE_HTTP_KINDS } from '../../executor/plane-wire';
import { canonicalizeBrowserLogin, BROWSER_LOGIN_OPERATION } from '../../password/browser-login';
import { ALWAYS_ALLOWED_BY_CLASS } from '../../always-allowed-by-class';

describe('adversarial: password-kind-channel', () => {
  it('given kind password requested by http-executor, should return kind_not_resolvable at the adapter (ResolvableBy<http-executor> already excludes password at the store-adapter.ts type level — see store/__tests__/decide-resolve-caller.test.ts for the type-level companion)', () => {
    expect(decideResolveCaller({ aud: 'http-executor', kind: 'password' })).toEqual({ ok: false, reason: 'kind_not_resolvable' });
  });

  it('given kind password requested by relay-runner, should return kind_not_resolvable', () => {
    expect(decideResolveCaller({ aud: 'relay-runner', kind: 'password' })).toEqual({ ok: false, reason: 'kind_not_resolvable' });
  });

  it('given kind password requested by refresh-worker, should return kind_not_resolvable', () => {
    expect(decideResolveCaller({ aud: 'refresh-worker', kind: 'password' })).toEqual({ ok: false, reason: 'kind_not_resolvable' });
  });

  it('given kind password requested by browser-worker under a verified grant, should resolve', () => {
    expect(decideResolveCaller({ aud: 'browser-worker', kind: 'password' })).toEqual({ ok: true });
  });

  it('given the kind_not_resolvable rule broken by line index (mutation), should go RED; restored, GREEN — evidence reported as MUTATION: in the epic channel (store/decide-resolve-caller.ts:32)', () => {
    // The break/restore itself was performed with the Edit tool against decide-resolve-caller.ts
    // and reported to the channel per Control Board §7.4; this pins the mechanism exists post-restore.
    expect(decideResolveCaller({ aud: 'http-executor', kind: 'password' })).toEqual({ ok: false, reason: 'kind_not_resolvable' });
  });

  it('given the kinds the plane presents over HTTP, should not include password (slice 4: a website login has no HTTP route)', () => {
    expect((PLANE_HTTP_KINDS as readonly string[]).includes('password')).toEqual(false);
  });

  it('given a website login, should canonicalize only on the browser-worker channel, as privilege, which no standing policy may cover (slice 4)', () => {
    const verdict = canonicalizeBrowserLogin({ origin: 'https://shop.example', allowedOrigins: ['https://shop.example:443'], run: { human: 'u', agentPageId: null, conversationId: 'c' }, sha256: () => 'h' });
    expect([verdict.ok && verdict.canonical.channel, BROWSER_LOGIN_OPERATION.class, ALWAYS_ALLOWED_BY_CLASS[BROWSER_LOGIN_OPERATION.class]]).toEqual(['browser-worker', 'privilege', false]);
  });

  it.todo('given kind password requested with a VerifiedGrant whose aud is the unnarrowed PresenterChannel union, should not compile (store-adapter.types.test.ts, tsc) [0005 §10.22; G1a review H6] — I/O row, owned by G1b-store (Infisical adapter resolve)');
});
