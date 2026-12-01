import { describe, it } from 'vitest';
import { assert } from './riteway';
import { fillKnownValues, redactFillSecrets, trimTruncatedTail } from '../redact-fill-secrets';

const knownValues = fillKnownValues({ password: 'p@ss word!', totpCodes: ['492039'] });

describe('redactFillSecrets', () => {
  it('given a result whose snapshot, URL and title reflect the password or the code, should scrub every spelling', () => {
    const response = {
      ok: true,
      result: {
        kind: 'read',
        page: { tabId: 'tab-1', url: 'https://shop.example.com/login?user=agent&password=p%40ss+word!&otp=492039', title: 'Welcome p@ss word!' },
        snapshot: '- textbox "Password": p@ss word!\n- text: you typed p%40ss%20word!',
        truncated: false,
      },
    };
    assert({
      given: 'the password raw, URI-encoded and form-encoded, and the TOTP code',
      should: 'replace each with [redacted] and say so',
      actual: redactFillSecrets({ value: response, knownValues }),
      expected: {
        redacted: true,
        value: {
          ok: true,
          result: {
            kind: 'read',
            page: { tabId: 'tab-1', url: 'https://shop.example.com/login?user=agent&password=[redacted]&otp=[redacted]', title: 'Welcome [redacted]' },
            snapshot: '- textbox "Password": [redacted]\n- text: you typed [redacted]',
            truncated: false,
          },
        },
      },
    });
  });

  it('given a password with characters only form encoding escapes, should scrub the spelling a GET form submits', () => {
    const password = "Hunter2!(x)~*'";
    const submitted = new URLSearchParams({ password }).toString();
    const known = fillKnownValues({ password, totpCodes: [] });
    assert({
      given: `a URL carrying ${submitted}, upper- and lower-case hex`,
      should: 'scrub both',
      actual: [submitted, submitted.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase())].map((query) => redactFillSecrets({ value: `https://shop.example/welcome?${query}`, knownValues: known }).value),
      expected: ['https://shop.example/welcome?password=[redacted]', 'https://shop.example/welcome?password=[redacted]'],
    });
  });

  it('given a truncated text that ends in the start of a filled value, should drop that tail', () => {
    assert({
      given: 'a snapshot cut inside the password, and one cut elsewhere',
      should: 'trim the partial password, leave the other alone',
      actual: [trimTruncatedTail({ text: '- text: you typed p@ss wo', knownValues }), trimTruncatedTail({ text: '- text: hello', knownValues })],
      expected: [{ text: '- text: you typed ', redacted: true }, { text: '- text: hello', redacted: false }],
    });
  });

  it('given a password that ends in its own prefix, scrubbed whole and then trimmed, should release none of it', () => {
    const password = 'BlueSky42BlueSky42';
    const known = fillKnownValues({ password, totpCodes: [] });
    const whole = redactFillSecrets({ value: `- text: ${password}`, knownValues: known }).value;
    assert({
      given: 'a truncated snapshot ending in the complete password',
      should: 'scrub the whole value first, leaving no half for the tail trim to expose',
      actual: trimTruncatedTail({ text: whole, knownValues: known }).text.includes('BlueSky'),
      expected: false,
    });
  });

  it('given a screenshot, should leave its pixels untouched', () => {
    const shot = { image: { mediaType: 'image/jpeg', base64: 'AAAA492039AAAA' }, page: { url: 'https://shop.example.com/', title: 'Shop' } };
    assert({
      given: 'base64 bytes that happen to contain the code',
      should: 'not alter the image',
      actual: redactFillSecrets({ value: shot, knownValues, skipKeys: ['base64'] }),
      expected: { value: shot, redacted: false },
    });
  });

  it('given nothing filled yet, should return the value as it was', () => {
    const value = { snapshot: 'anything' };
    assert({ given: 'no known values', should: 'be the identity', actual: redactFillSecrets({ value, knownValues: [] }).value === value, expected: true });
  });
});
