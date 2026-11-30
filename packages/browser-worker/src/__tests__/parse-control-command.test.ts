import { describe, it } from 'vitest';
import { assert } from './riteway.js';
import { parseControlCommand } from '../parse-control-command.js';
import { BROWSER_OPERATION_LIMITS } from '../browser-operation.js';

describe('parseControlCommand', () => {
  it('accepts every typed operation in its exact shape', () => {
    const commands = [
      { type: 'operation', operation: { kind: 'navigate', url: 'https://example.com/' } },
      { type: 'operation', operation: { kind: 'click', ref: 'e12' } },
      { type: 'operation', operation: { kind: 'type', ref: 'f1e3', text: 'hello', submit: true } },
      { type: 'operation', operation: { kind: 'read' } },
      { type: 'operation', operation: { kind: 'screenshot' } },
      { type: 'operation', operation: { kind: 'tabs', action: 'list' } },
      { type: 'operation', operation: { kind: 'tabs', action: 'open', url: 'https://example.com/' } },
      { type: 'operation', operation: { kind: 'tabs', action: 'select', tabId: 'tab-2' } },
      { type: 'operation', operation: { kind: 'tabs', action: 'close', tabId: 'tab-2' } },
    ];
    assert({
      given: 'each typed operation',
      should: 'return it unchanged',
      actual: commands.map((c) => parseControlCommand(c)),
      expected: commands,
    });
  });

  it('accepts the human and server commands', () => {
    const commands = [
      { type: 'take-over' },
      { type: 'release' },
      { type: 'view-frame' },
      { type: 'audit' },
      { type: 'human-input', input: { kind: 'click', x: 10, y: 20.5 } },
      { type: 'human-input', input: { kind: 'text', text: 'typed by a person' } },
      { type: 'human-input', input: { kind: 'key', key: 'Enter' } },
    ];
    assert({
      given: 'take-over, release, view-frame, audit and each human input',
      should: 'return them unchanged',
      actual: commands.map((c) => parseControlCommand(c)),
      expected: commands,
    });
  });

  it('drops fields the typed shape does not declare', () => {
    assert({
      given: 'a click carrying an extra script field',
      should: 'return only the declared fields',
      actual: parseControlCommand({ type: 'operation', operation: { kind: 'click', ref: 'e1', script: 'document.cookie' }, extra: 1 }),
      expected: { type: 'operation', operation: { kind: 'click', ref: 'e1' } },
    });
  });

  it('parses a sealed login and the fill-key command, and nothing that rides along', () => {
    const sealed = { v: 1, epk: 'A'.repeat(43), iv: 'B'.repeat(16), ct: 'C'.repeat(200), tag: 'D'.repeat(22) };
    assert({
      given: 'a login operation carrying a sealed blob and an extra field, and a fill-key command',
      should: 'keep exactly the fill id and the sealed fields',
      actual: [
        parseControlCommand({ type: 'operation', operation: { kind: 'login', fillId: 'fill_id_0123456789', sealed: { ...sealed, extra: 'x' }, password: 'hunter2' } }),
        parseControlCommand({ type: 'fill-key', publicKey: 'injected' }),
      ],
      expected: [{ type: 'operation', operation: { kind: 'login', fillId: 'fill_id_0123456789', sealed } }, { type: 'fill-key' }],
    });
  });

  it('refuses a login that is not a well-formed sealed blob', () => {
    const sealed = { v: 1, epk: 'A'.repeat(43), iv: 'B'.repeat(16), ct: 'C'.repeat(200), tag: 'D'.repeat(22) };
    const refused = [
      { kind: 'login', sealed },
      { kind: 'login', fillId: 'short', sealed },
      { kind: 'login', fillId: 'fill_id_0123456789' },
      { kind: 'login', fillId: 'fill_id_0123456789', sealed: null },
      { kind: 'login', fillId: 'fill_id_0123456789', sealed: { ...sealed, v: 2 } },
      { kind: 'login', fillId: 'fill_id_0123456789', sealed: { ...sealed, epk: 'A'.repeat(44) } },
      { kind: 'login', fillId: 'fill_id_0123456789', sealed: { ...sealed, iv: 'not base64url!' } },
      { kind: 'login', fillId: 'fill_id_0123456789', sealed: { ...sealed, ct: 'C'.repeat(BROWSER_OPERATION_LIMITS.maxSealedChars + 1) } },
      { kind: 'login', fillId: 'fill_id_0123456789', sealed: { ...sealed, tag: '' } },
      { kind: 'login', fillId: 'fill_id_0123456789', sealed: { ...sealed, tag: 7 } },
    ];
    assert({
      given: 'logins missing a fill id or carrying a malformed sealed blob',
      should: 'refuse each',
      actual: refused.map((operation) => parseControlCommand({ type: 'operation', operation })),
      expected: refused.map(() => null),
    });
  });

  it('parses a sealed saved sign-in and a capture command, and nothing that rides along', () => {
    const sealed = { v: 1, epk: 'A'.repeat(43), iv: 'B'.repeat(16), ct: 'C'.repeat(40_000), tag: 'D'.repeat(22) };
    const captureKey = { keyId: 'ck_0123456789abcdef', publicKey: 'E'.repeat(43) };
    assert({
      given: 'a restore carrying a session-sized sealed blob and extras, and a capture with an extra state field',
      should: 'keep exactly the declared fields (a capture never carries state in)',
      actual: [
        parseControlCommand({ type: 'operation', operation: { kind: 'restore', fillId: 'fill_id_0123456789', sealed: { ...sealed, extra: 'x' }, cookies: [] } }),
        parseControlCommand({ type: 'capture', accountId: 'acct0123456789abcdef', origin: 'https://shop.example', signInId: 'signin_0123456789ab', captureKey: { ...captureKey, privateKey: 'x' }, state: { cookies: [] } }),
      ],
      expected: [
        { type: 'operation', operation: { kind: 'restore', fillId: 'fill_id_0123456789', sealed } },
        { type: 'capture', accountId: 'acct0123456789abcdef', origin: 'https://shop.example', signInId: 'signin_0123456789ab', captureKey },
      ],
    });
  });

  it('refuses a restore or capture that is not well formed', () => {
    const sealed = { v: 1, epk: 'A'.repeat(43), iv: 'B'.repeat(16), ct: 'C'.repeat(200), tag: 'D'.repeat(22) };
    const captureKey = { keyId: 'ck_0123456789abcdef', publicKey: 'E'.repeat(43) };
    const refused = [
      { type: 'operation', operation: { kind: 'restore', fillId: 'short', sealed } },
      { type: 'operation', operation: { kind: 'restore', fillId: 'fill_id_0123456789', sealed: { ...sealed, ct: 'C'.repeat(BROWSER_OPERATION_LIMITS.maxSealedSessionChars + 1) } } },
      { type: 'capture', accountId: 'acct0123456789abcdef', origin: 'https://shop.example', captureKey },
      { type: 'capture', accountId: 'acct0123456789abcdef', origin: 'https://shop.example', signInId: 'short', captureKey },
      { type: 'capture', accountId: 'short', origin: 'https://shop.example', signInId: 'signin_0123456789ab', captureKey },
      { type: 'capture', accountId: 'acct0123456789abcdef', captureKey },
      { type: 'capture', accountId: 'acct0123456789abcdef', origin: 'https://shop.example', captureKey: { ...captureKey, publicKey: 'E'.repeat(42) } },
      { type: 'capture', accountId: 'acct0123456789abcdef', origin: 'https://shop.example', captureKey: { publicKey: captureKey.publicKey } },
      { type: 'capture', accountId: 'acct0123456789abcdef', origin: 'https://shop.example' },
      { type: 'capture', accountId: 7, origin: 'https://shop.example', captureKey },
      { type: 'capture', accountId: 'acct0123456789abcdef', origin: 'https://shop.example', captureKey: { ...captureKey, keyId: '' } },
      { type: 'capture', accountId: 'acct0123456789abcdef', origin: 'https://shop.example', captureKey: { ...captureKey, keyId: 'k'.repeat(65) } },
    ];
    assert({ given: 'malformed restores and captures', should: 'refuse each', actual: refused.map((command) => parseControlCommand(command)), expected: refused.map(() => null) });
  });

  it('parses a capture that says when the saved sign-in ends, and a sign-out for a login’s sites (review #3054)', () => {
    const captureKey = { keyId: 'ck_0123456789abcdef', publicKey: 'E'.repeat(43) };
    const capture = { type: 'capture', accountId: 'acct0123456789abcdef', origin: 'https://shop.example', signInId: 'signin_0123456789ab', captureKey } as const;
    assert({
      given: 'a capture with an end, and a sign-out for two sites with an extra field',
      should: 'keep the end, and exactly the sites, as the plane spells them',
      actual: [parseControlCommand({ ...capture, until: 1_800_000_000_000 }), parseControlCommand({ type: 'sign-out', allowedOrigins: ['https://shop.example', 'https://mail.example:8443'], userId: 'x' })],
      expected: [{ ...capture, until: 1_800_000_000_000 }, { type: 'sign-out', allowedOrigins: ['https://shop.example:443', 'https://mail.example:8443'] }],
    });
  });

  it('refuses a capture whose end is not a time, and a sign-out naming no site, too many or not sites', () => {
    const captureKey = { keyId: 'ck_0123456789abcdef', publicKey: 'E'.repeat(43) };
    const capture = { type: 'capture', accountId: 'acct0123456789abcdef', origin: 'https://shop.example', signInId: 'signin_0123456789ab', captureKey };
    const refused = [
      { ...capture, until: '1800000000000' },
      { ...capture, until: -1 },
      { ...capture, until: 1.5 },
      { ...capture, until: Infinity },
      { type: 'sign-out' },
      { type: 'sign-out', allowedOrigins: [] },
      { type: 'sign-out', allowedOrigins: 'https://shop.example' },
      { type: 'sign-out', allowedOrigins: ['not a url'] },
      { type: 'sign-out', allowedOrigins: [7] },
      { type: 'sign-out', allowedOrigins: Array.from({ length: 51 }, (_, index) => `https://s${index}.example`) },
    ];
    assert({ given: 'malformed captures and sign-outs', should: 'refuse each', actual: refused.map((command) => parseControlCommand(command)), expected: refused.map(() => null) });
  });

  it('refuses anything that is not a typed command', () => {
    const tooLongUrl = `https://example.com/${'a'.repeat(BROWSER_OPERATION_LIMITS.maxUrlLength)}`;
    const refused = [
      null,
      'navigate',
      [],
      { type: 'eval', script: '1+1' },
      { type: 'operation' },
      { type: 'operation', operation: null },
      { type: 'operation', operation: { kind: 'evaluate', expression: 'document.cookie' } },
      { type: 'operation', operation: { kind: 'cookies' } },
      { type: 'operation', operation: { kind: 'navigate' } },
      { type: 'operation', operation: { kind: 'navigate', url: 42 } },
      { type: 'operation', operation: { kind: 'navigate', url: tooLongUrl } },
      { type: 'operation', operation: { kind: 'click', ref: 'button.submit' } },
      { type: 'operation', operation: { kind: 'click', ref: '' } },
      { type: 'operation', operation: { kind: 'click', ref: 'e'.repeat(BROWSER_OPERATION_LIMITS.maxRefLength + 1) } },
      { type: 'operation', operation: { kind: 'type', ref: 'e1', text: 'x' } },
      { type: 'operation', operation: { kind: 'type', ref: 'e1', text: 'x'.repeat(BROWSER_OPERATION_LIMITS.maxTextLength + 1), submit: false } },
      { type: 'operation', operation: { kind: 'tabs' } },
      { type: 'operation', operation: { kind: 'tabs', action: 'duplicate' } },
      { type: 'operation', operation: { kind: 'tabs', action: 'select' } },
      { type: 'operation', operation: { kind: 'tabs', action: 'close', tabId: 'x'.repeat(BROWSER_OPERATION_LIMITS.maxTabIdLength + 1) } },
      { type: 'operation', operation: { kind: 'tabs', action: 'open' } },
      { type: 'human-input' },
      { type: 'human-input', input: { kind: 'click', x: Number.NaN, y: 1 } },
      { type: 'human-input', input: { kind: 'click', x: -1, y: 1 } },
      { type: 'human-input', input: { kind: 'click', x: 1 } },
      { type: 'human-input', input: { kind: 'text', text: 7 } },
      { type: 'human-input', input: { kind: 'key', key: 'F12' } },
      { type: 'human-input', input: { kind: 'paste' } },
    ];
    assert({
      given: 'untyped, unknown or out-of-bounds commands (eval, cookies, selectors, oversized text, bad coordinates, unlisted keys)',
      should: 'refuse each',
      actual: refused.map((c) => parseControlCommand(c)),
      expected: refused.map(() => null),
    });
  });
});
