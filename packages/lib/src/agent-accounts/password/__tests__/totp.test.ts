import { describe, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { assert } from './riteway';
import { codeAt, decodeBase32, encodeBase32, encodeTotpSecret, parseTotpSecret, totpWindow, type TotpHmac, type TotpParameters } from '../totp';

const hmac: TotpHmac = ({ algorithm, key, message }) => new Uint8Array(createHmac(algorithm.toLowerCase(), key).update(message).digest());
const seed = (ascii: string) => encodeBase32(new TextEncoder().encode(ascii));
const at = (totp: TotpParameters, seconds: number) => totpWindow({ totp, now: seconds * 1000, steps: 1, hmac })[0]!.code;

describe('totp (RFC 6238 Appendix B)', () => {
  const sha1: TotpParameters = { secret: seed('12345678901234567890'), algorithm: 'SHA1', digits: 8, period: 30 };
  const sha256: TotpParameters = { secret: seed('12345678901234567890123456789012'), algorithm: 'SHA256', digits: 8, period: 30 };
  const sha512: TotpParameters = { secret: seed('1234567890123456789012345678901234567890123456789012345678901234'), algorithm: 'SHA512', digits: 8, period: 30 };

  it('given the RFC test seeds and times, should produce the RFC codes for every algorithm', () => {
    assert({
      given: 'T = 59, 1111111109, 1234567890 and 20000000000',
      should: 'match the published 8-digit values',
      actual: [59, 1111111109, 1234567890, 20000000000].map((t) => [at(sha1, t), at(sha256, t), at(sha512, t)]),
      expected: [
        ['94287082', '46119246', '90693936'],
        ['07081804', '68084774', '25091201'],
        ['89005924', '91819424', '93441116'],
        ['65353130', '77737706', '47863826'],
      ],
    });
  });

  it('given a window of three steps, should cover now and the next two, and pick the code valid at a later moment', () => {
    const codes = totpWindow({ totp: { ...sha1, digits: 6 }, now: 59_000, steps: 3, hmac });
    assert({
      given: 'now = 59 s with a 30 s period',
      should: 'start at the step 30–60 s and pick the 60–90 s code at 61 s; none after the window',
      actual: { spans: codes.map((code) => [code.from, code.until]), later: codeAt({ codes, now: 61_000 }) === codes[1]!.code, expired: codeAt({ codes, now: 120_000 }) },
      expected: { spans: [[30_000, 60_000], [60_000, 90_000], [90_000, 120_000]], later: true, expired: null },
    });
  });
});

describe('decodeBase32 (canonical only)', () => {
  it('given lengths that cannot end on a whole byte, or leftover bits that are not zero, should refuse', () => {
    const valid = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    assert({
      given: 'a valid seed, then one extra character (33 % 8 = 1), then a 34-character seed whose last character sets padding bits, then the same with zero padding bits',
      should: 'decode the first and the last, refuse the two non-canonical ones',
      actual: [`${valid}`, `${valid}A`, `${valid}GF`, `${valid}GE`].map((seed) => decodeBase32(seed) !== null),
      expected: [true, false, false, true],
    });
  });
});

describe('a seed stored before the strict rule', () => {
  it('given a non-canonical stored seed, should refuse it at enrollment but still read it (and its codes) when stored', () => {
    const legacy = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGF';
    const stored = parseTotpSecret(legacy, { strict: false });
    assert({
      given: 'a 34-character seed with non-zero padding bits',
      should: 'be totp_invalid when enrolled, readable when stored, with codes from the same key bytes as its canonical spelling',
      actual: [parseTotpSecret(legacy).ok, stored.ok, stored.ok && totpWindow({ totp: stored.totp, now: 59_000, steps: 1, hmac })[0]!.code === totpWindow({ totp: { ...stored.totp, secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGE' }, now: 59_000, steps: 1, hmac })[0]!.code],
      expected: [false, true, true],
    });
  });
});

describe('parseTotpSecret', () => {
  const base = seed('12345678901234567890');

  it('given a bare seed as people copy it, should normalize to SHA1, 6 digits, 30 s', () => {
    assert({
      given: 'a lower-case seed with spaces and padding',
      should: 'parse to the canonical parameters',
      actual: parseTotpSecret(` ${base.toLowerCase().replace(/(.{4})/g, '$1 ')}== `),
      expected: { ok: true, totp: { secret: base, algorithm: 'SHA1', digits: 6, period: 30 } },
    });
  });

  it('given an otpauth URI with non-default parameters, should keep them, and round-trip through the stored form', () => {
    const parsed = parseTotpSecret(`otpauth://totp/Example:alice@example.com?secret=${base}&issuer=Example&algorithm=sha256&digits=8&period=60`);
    assert({
      given: 'algorithm SHA256, 8 digits, 60 s',
      should: 'carry them into the canonical form, which parses back to itself',
      actual: parsed.ok ? [parsed.totp, parseTotpSecret(encodeTotpSecret(parsed.totp))] : parsed,
      expected: [
        { secret: base, algorithm: 'SHA256', digits: 8, period: 60 },
        { ok: true, totp: { secret: base, algorithm: 'SHA256', digits: 8, period: 60 } },
      ],
    });
  });

  it('given HOTP, a short or non-base32 seed, an unknown algorithm, bad digits or period, should refuse', () => {
    const inputs = [
      `otpauth://hotp/x?secret=${base}&counter=1`,
      'JBSWY3DP',
      'not base32 at all!',
      `otpauth://totp/x?secret=${base}&algorithm=MD5`,
      `otpauth://totp/x?secret=${base}&digits=4`,
      `otpauth://totp/x?secret=${base}&period=5`,
      'otpauth://totp/x',
      '',
    ];
    assert({
      given: 'eight malformed setups',
      should: 'refuse each with totp_invalid',
      actual: inputs.map((input) => parseTotpSecret(input).ok),
      expected: inputs.map(() => false),
    });
  });
});
