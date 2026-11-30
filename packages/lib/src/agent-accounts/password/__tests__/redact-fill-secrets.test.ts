import { describe, it } from 'vitest';
import { assert } from './riteway';
import { fillKnownValues, redactFillSecrets } from '../redact-fill-secrets';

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
