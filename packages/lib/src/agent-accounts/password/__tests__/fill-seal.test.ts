import { describe, it } from 'vitest';
import { assert } from './riteway';
import { generateFillKey, isFillSealKey, openFill, sealFill, type FillPayload } from '../fill-seal';

const payload: Omit<FillPayload, 'v' | 'fillId'> = {
  origin: 'https://shop.example.com:443',
  allowedOrigins: ['https://shop.example.com:443'],
  username: 'agent',
  password: 'correct horse battery staple',
  totp: [{ from: 0, until: 30_000, code: '123456' }],
  exp: 1_000,
  forUserId: 'user_1',
};

describe('fill seal', () => {
  it('given a login sealed to a one-time fill key, should open only with that key, intact', () => {
    const worker = generateFillKey();
    const sealed = sealFill({ to: worker.key, payload })!;
    const other = generateFillKey();
    assert({
      given: 'the sealed blob, then a different worker key',
      should: 'open to the exact payload with its own key, never with another, and carry no plaintext',
      actual: {
        opened: openFill({ sealed, fillId: worker.key.fillId, publicKey: worker.key.publicKey, privateKey: worker.privateKey }),
        otherKey: openFill({ sealed, fillId: worker.key.fillId, publicKey: other.key.publicKey, privateKey: other.privateKey }),
        plaintextVisible: JSON.stringify(sealed).includes('horse') || JSON.stringify(sealed).includes('123456'),
        keyShape: isFillSealKey(worker.key),
      },
      expected: { opened: { v: 1, fillId: worker.key.fillId, ...payload }, otherKey: null, plaintextVisible: false, keyShape: true },
    });
  });

  it('given a tampered ciphertext, tag or fill id, should refuse to open', () => {
    const worker = generateFillKey();
    const sealed = sealFill({ to: worker.key, payload })!;
    const flip = (text: string) => (text[0] === 'A' ? `B${text.slice(1)}` : `A${text.slice(1)}`);
    const open = (overrides: Partial<typeof sealed>, fillId = worker.key.fillId) => openFill({ sealed: { ...sealed, ...overrides }, fillId, publicKey: worker.key.publicKey, privateKey: worker.privateKey });
    assert({
      given: 'a flipped ciphertext, a flipped tag, a short tag and another fill id',
      should: 'open none of them',
      actual: [open({ ct: flip(sealed.ct) }), open({ tag: flip(sealed.tag) }), open({ tag: sealed.tag.slice(0, 8) }), open({}, 'another-fill-id-0000')],
      expected: [null, null, null, null],
    });
  });

  it('given a key that is not an X25519 public key, should not seal', () => {
    assert({
      given: 'a malformed public key',
      should: 'return null',
      actual: sealFill({ to: { fillId: 'fill-id-000000000000', publicKey: 'not-a-key' }, payload }),
      expected: null,
    });
  });

  it('given a login sealed for an agent, should carry that agent; given one naming a malformed agent, should refuse it', () => {
    const worker = generateFillKey();
    const open = (forAgent: unknown) => {
      const sealed = sealFill({ to: worker.key, payload: { ...payload, forAgent } as never })!;
      return openFill({ sealed, fillId: worker.key.fillId, publicKey: worker.key.publicKey, privateKey: worker.privateKey });
    };
    assert({
      given: 'a login for agent page A, one for no agent field (an older plane), and one naming a malformed agent',
      should: 'carry A, open without an agent, and refuse the malformed one',
      actual: [open({ kind: 'agent', agentPageId: 'page_a' })?.forAgent, open(undefined)?.forAgent ?? 'none', open({ kind: 'agent' })],
      expected: [{ kind: 'agent', agentPageId: 'page_a' }, 'none', null],
    });
  });

  it('given a login sealed for its account, should carry it; given a malformed account id, should refuse it (delta N2)', () => {
    const worker = generateFillKey();
    const open = (accountId: unknown) => {
      const sealed = sealFill({ to: worker.key, payload: { ...payload, accountId } as never })!;
      return openFill({ sealed, fillId: worker.key.fillId, publicKey: worker.key.publicKey, privateKey: worker.privateKey });
    };
    assert({
      given: 'a login sealed for its account, one from an older plane, and two malformed ids',
      should: 'carry the id, open without one, and refuse the malformed',
      actual: [open('acct_login_0123456789')?.accountId, open(undefined)?.accountId ?? 'none', open(''), open(7)],
      expected: ['acct_login_0123456789', 'none', null, null],
    });
  });
});
