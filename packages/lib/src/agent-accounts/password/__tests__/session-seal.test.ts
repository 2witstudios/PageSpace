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
    const sealed = sealSessionCapture({ to: plane.key, payload: { accountId: ACCOUNT, forUserId: 'user_1', allowedOrigins: ['https://shop.example.com:443'], state, capturedAt: 1 } })!;
    assert({
      given: 'a capture sealed to the plane for one account',
      should: 'open with that key and account, never with another key or account, and carry no plaintext',
      actual: {
        opened: openSessionCapture({ sealed, accountId: ACCOUNT, key: plane })?.state,
        otherKey: openSessionCapture({ sealed, accountId: ACCOUNT, key: other }),
        otherAccount: openSessionCapture({ sealed, accountId: 'acctzzzzzzzzzzzzzzzzzzzz', key: plane }),
        visible: JSON.stringify(sealed).includes(TOKEN),
      },
      expected: { opened: state, otherKey: null, otherAccount: null, visible: false },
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
    const sealed = sealSessionRestore({ to: worker.key, payload: { origin: 'https://shop.example.com:443', allowedOrigins: ['https://shop.example.com:443'], state, exp: 5, forUserId: 'user_1' } })!;
    const args = { sealed, fillId: worker.key.fillId, publicKey: worker.key.publicKey, privateKey: worker.privateKey };
    assert({
      given: 'a restore sealed to a fill key',
      should: 'open as a session restore for that person, not as a login',
      actual: { forUserId: openSessionRestore(args)?.forUserId, asLogin: openFill(args), otherWorker: openSessionRestore({ ...args, privateKey: generateFillKey().privateKey }) },
      expected: { forUserId: 'user_1', asLogin: null, otherWorker: null },
    });
  });
});
