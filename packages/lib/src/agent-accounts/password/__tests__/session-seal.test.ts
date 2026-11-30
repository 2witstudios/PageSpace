import { describe, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { assert } from './riteway';
import { generateFillKey, openFill } from '../fill-seal';
import { deriveCaptureKey, openSessionCapture, openSessionRestore, sealSessionCapture, sealSessionRestore } from '../session-seal';
import type { BrowserStorageState } from '../session-state';

const TOKEN = 'session-token-canary-0123456789';
const state: BrowserStorageState = { cookies: [{ name: 'sid', value: TOKEN, domain: 'shop.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }], origins: [] };
const ACCOUNT = 'acct0123456789abcdefghij';

describe('session capture (worker → plane)', () => {
  it('opens only with the plane’s capture key and only for the account it was sealed for', () => {
    const plane = deriveCaptureKey(randomBytes(32));
    const other = deriveCaptureKey(randomBytes(32));
    const sealed = sealSessionCapture({ to: plane.key, payload: { accountId: ACCOUNT, forUserId: 'user_1', forAgent: { kind: 'agent', agentPageId: 'page_a' }, allowedOrigins: ['https://shop.example.com:443'], state, capturedAt: 1 } })!;
    assert({
      given: 'a capture sealed to the plane for one account',
      should: 'open with that key and account, never with another key or account, and carry no plaintext',
      actual: {
        opened: openSessionCapture({ sealed, accountId: ACCOUNT, key: plane })?.state,
        agent: openSessionCapture({ sealed, accountId: ACCOUNT, key: plane })?.forAgent,
        otherKey: openSessionCapture({ sealed, accountId: ACCOUNT, key: other }),
        otherAccount: openSessionCapture({ sealed, accountId: 'acctzzzzzzzzzzzzzzzzzzzz', key: plane }),
        visible: JSON.stringify(sealed).includes(TOKEN),
      },
      expected: { opened: state, agent: { kind: 'agent', agentPageId: 'page_a' }, otherKey: null, otherAccount: null, visible: false },
    });
  });

  it('derives the same capture key from the same secret on every replica, and a different one from another secret', () => {
    const secret = randomBytes(32);
    assert({ given: 'one secret twice and another', should: 'agree, then differ', actual: [deriveCaptureKey(secret).key.publicKey === deriveCaptureKey(secret).key.publicKey, deriveCaptureKey(secret).key.publicKey === deriveCaptureKey(randomBytes(32)).key.publicKey], expected: [true, false] });
  });
});

describe('session restore (plane → worker)', () => {
  it('opens only with the worker’s one-time key, and is never mistaken for a sealed login (or the reverse)', () => {
    const worker = generateFillKey();
    const sealed = sealSessionRestore({ to: worker.key, payload: { origin: 'https://shop.example.com:443', allowedOrigins: ['https://shop.example.com:443'], state, exp: 5, forUserId: 'user_1', forAgent: { kind: 'global' }, signedInUntil: 9, loginAccountId: 'acct_login_0123456789' } })!;
    const args = { sealed, fillId: worker.key.fillId, publicKey: worker.key.publicKey, privateKey: worker.privateKey };
    assert({
      given: 'a restore sealed to a fill key',
      should: 'open as a session restore for that person, not as a login',
      actual: { forUserId: openSessionRestore(args)?.forUserId, forAgent: openSessionRestore(args)?.forAgent, until: openSessionRestore(args)?.signedInUntil, login: openSessionRestore(args)?.loginAccountId, asLogin: openFill(args), otherWorker: openSessionRestore({ ...args, privateKey: generateFillKey().privateKey }) },
      expected: { forUserId: 'user_1', forAgent: { kind: 'global' }, until: 9, login: 'acct_login_0123456789', asLogin: null, otherWorker: null },
    });
  });
});

describe('the agent a saved sign-in is sealed for (review M2)', () => {
  it('refuses a capture or a restore that names no agent, or names one malformed', () => {
    const plane = deriveCaptureKey(randomBytes(32));
    const worker = generateFillKey();
    const capture = (forAgent: unknown) =>
      openSessionCapture({ sealed: sealSessionCapture({ to: plane.key, payload: { accountId: ACCOUNT, forUserId: 'user_1', forAgent, allowedOrigins: ['https://shop.example.com:443'], state, capturedAt: 1 } as never })!, accountId: ACCOUNT, key: plane })?.forAgent ?? null;
    const restore = (forAgent: unknown) => {
      const sealed = sealSessionRestore({ to: worker.key, payload: { origin: 'https://shop.example.com:443', allowedOrigins: ['https://shop.example.com:443'], state, exp: 5, forUserId: 'user_1', forAgent, signedInUntil: 9, loginAccountId: 'acct_login_0123456789' } as never })!;
      return openSessionRestore({ sealed, fillId: worker.key.fillId, publicKey: worker.key.publicKey, privateKey: worker.privateKey })?.forAgent ?? null;
    };
    const malformed = [undefined, null, {}, { kind: 'agent' }, { kind: 'agent', agentPageId: '' }, { kind: 'global', agentPageId: 'page_a' }];
    assert({
      given: 'captures and restores naming no agent or a malformed one',
      should: 'open none of them',
      actual: { captures: malformed.map(capture), restores: malformed.map(restore) },
      expected: { captures: malformed.map(() => null), restores: malformed.map(() => null) },
    });
  });
});

describe('when a restored sign-in ends', () => {
  it('refuses a restore that does not say when the sign-in ends', () => {
    const worker = generateFillKey();
    const open = (signedInUntil: unknown) => {
      const sealed = sealSessionRestore({ to: worker.key, payload: { origin: 'https://shop.example.com:443', allowedOrigins: ['https://shop.example.com:443'], state, exp: 5, forUserId: 'user_1', forAgent: { kind: 'global' }, signedInUntil, loginAccountId: 'acct_login_0123456789' } as never })!;
      return openSessionRestore({ sealed, fillId: worker.key.fillId, publicKey: worker.key.publicKey, privateKey: worker.privateKey })?.signedInUntil ?? null;
    };
    assert({ given: 'an end, none, a string and infinity', should: 'open only the first', actual: [open(9), open(undefined), open('9'), open(Infinity)], expected: [9, null, null, null] });
  });
});

describe('the login a restored sign-in came from (delta N2)', () => {
  it('refuses a restore that does not name its login', () => {
    const worker = generateFillKey();
    const open = (loginAccountId: unknown) => {
      const sealed = sealSessionRestore({ to: worker.key, payload: { origin: 'https://shop.example.com:443', allowedOrigins: ['https://shop.example.com:443'], state, exp: 5, forUserId: 'user_1', forAgent: { kind: 'global' }, signedInUntil: 9, loginAccountId } as never })!;
      return openSessionRestore({ sealed, fillId: worker.key.fillId, publicKey: worker.key.publicKey, privateKey: worker.privateKey })?.loginAccountId ?? null;
    };
    assert({ given: 'a login id, none, an empty one and a number', should: 'open only the first', actual: [open('acct_login_0123456789'), open(undefined), open(''), open(7)], expected: ['acct_login_0123456789', null, null, null] });
  });
});
