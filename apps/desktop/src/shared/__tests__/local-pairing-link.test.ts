import { describe, expect, test } from 'vitest';
import { readLocalPairingLink } from '../local-pairing-link';

describe('Desktop pairing links', () => {
  const id = 'a'.repeat(43);
  const request = `pagespace://connect-computer?request=${id}`;

  test('accepts the opaque request identifier under the PageSpace protocol', () => {
    expect(readLocalPairingLink(request, 'pagespace:')).toBe(id);
  });

  test.each([
    `${request}&origin=https://elsewhere.example`,
    `${request}#different-fragment`,
    `pagespace-coder://connect-computer?request=${id}`,
    `pagespace://connect-computer/path?request=${id}`,
    'pagespace://connect-computer?request=short',
  ])('refuses unexpected link form %s', (link) => {
    expect(readLocalPairingLink(link, 'pagespace:')).toBeNull();
  });
});
