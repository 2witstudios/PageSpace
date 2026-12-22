import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { imagoReturnPath, signInLocation } from './sign-in-url';

const nextOf = (location: string): string | null => new URL(location, 'http://x').searchParams.get('next');

describe('imagoReturnPath()', () => {
  test('paths under the basePath', () => {
    assert({
      given: 'the imago root (basePath-relative "/")',
      should: 'return /imago',
      actual: imagoReturnPath('/'),
      expected: '/imago',
    });

    assert({
      given: 'a nested imago path',
      should: 'prefix it with the basePath',
      actual: imagoReturnPath('/drive-1/files/page-9'),
      expected: '/imago/drive-1/files/page-9',
    });

    assert({
      given: 'a percent-encoded segment',
      should: 'keep it as requested',
      actual: imagoReturnPath('/drive-1/files/caf%C3%A9'),
      expected: '/imago/drive-1/files/caf%C3%A9',
    });
  });

  test('look-alikes and smuggling attempts', () => {
    const cases: Array<[string, string]> = [
      ['a protocol-relative path', '//evil.com'],
      ['a doubled slash mid-path', '/drive-1//evil.com'],
      ['a backslash', '/\\evil.com'],
      ['an encoded backslash', '/%5Cevil.com'],
      ['an encoded double slash', '/%2F%2Fevil.com'],
      ['a dot-segment escape', '/../auth/signin'],
      ['an encoded dot-segment escape', '/%2e%2e/auth/signin'],
      ['a scheme in the path', '/javascript:alert(1)'],
      ['an encoded scheme in the path', '/javascript%3Aalert(1)'],
      ['an absolute URL', 'https://evil.com/imago'],
      ['a path without a leading slash', 'evil.com'],
      ['a malformed escape', '/%E0%A4%A'],
      ['a control character', '/a%0d%0aLocation:evil'],
    ];

    for (const [given, pathname] of cases) {
      assert({
        given,
        should: 'fall back to the bare /imago root',
        actual: imagoReturnPath(pathname),
        expected: '/imago',
      });
    }
  });

  test('missing input', () => {
    assert({
      given: 'no pathname (a request middleware never saw)',
      should: 'fall back to the bare /imago root',
      actual: imagoReturnPath(null),
      expected: '/imago',
    });
  });
});

describe('signInLocation()', () => {
  test('redirect target', () => {
    const location = signInLocation('/drive-1/files');

    assert({
      given: 'an imago path',
      should: 'point at sign-in, outside /imago, on whatever origin the browser is on',
      actual: location,
      expected: '/auth/signin?next=%2Fimago%2Fdrive-1%2Ffiles',
    });

    assert({
      given: 'an imago path',
      should: 'carry the requested imago path as next=',
      actual: nextOf(location),
      expected: '/imago/drive-1/files',
    });

    assert({
      given: 'an imago path',
      should: 'carry no other query parameter',
      actual: [...new URL(location, 'http://x').searchParams.keys()],
      expected: ['next'],
    });
  });

  test('look-alike path', () => {
    assert({
      given: 'a protocol-relative look-alike',
      should: 'never forward it as next=',
      actual: nextOf(signInLocation('//evil.com')),
      expected: '/imago',
    });
  });
});
