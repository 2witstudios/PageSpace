/**
 * TOTP for website logins (slice 4; RFC 6238 over RFC 4226, threat model §5
 * "TOTP secret"). Pure: the HMAC is injected.
 *
 * A person pastes the site's authenticator setup as either an `otpauth://totp/…`
 * URI (what the QR code encodes) or the bare base32 seed. Either is normalized
 * into one canonical `otpauth://totp/PageSpace?secret=…&algorithm=…&digits=…&period=…`
 * string — the `password` material's `totpSecret` — so the parameters a site
 * chose (SHA-256, 8 digits, a 60-second period) survive storage.
 *
 * The seed never leaves the credential plane. The plane computes the codes for
 * the current step and the next few (`totpWindow`) and seals only those to the
 * browser worker, which types the one valid at that moment; the code is never
 * returned to the model.
 */
export type TotpAlgorithm = 'SHA1' | 'SHA256' | 'SHA512';

export type TotpParameters = {
  /** RFC 4648 base32, upper case, no padding. */
  readonly secret: string;
  readonly algorithm: TotpAlgorithm;
  readonly digits: 6 | 7 | 8;
  /** Seconds per step. */
  readonly period: number;
};

/** HMAC over raw bytes, injected so this module stays pure. */
export type TotpHmac = (input: { readonly algorithm: TotpAlgorithm; readonly key: Uint8Array; readonly message: Uint8Array }) => Uint8Array;

export type TotpCode = {
  /** The step's first millisecond. */
  readonly from: number;
  /** The first millisecond after it. */
  readonly until: number;
  readonly code: string;
};

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** 80 bits: the shortest seed authenticator apps accept. */
const MIN_SECRET_BYTES = 10;
const MAX_SECRET_BYTES = 128;
const MIN_PERIOD = 15;
const MAX_PERIOD = 300;
const ALGORITHMS: readonly TotpAlgorithm[] = ['SHA1', 'SHA256', 'SHA512'];
const DIGITS: readonly TotpParameters['digits'][] = [6, 7, 8];

/** Unpadded base32 lengths that end on a whole byte: 1, 3 and 6 leftover characters cannot encode one. */
const CANONICAL_TAILS: ReadonlySet<number> = new Set([0, 2, 4, 5, 7]);

/**
 * RFC 4648 base32 → bytes. `strict` (enrollment): null unless it is the canonical encoding (whole bytes, zero padding
 * bits). Lenient (a seed already stored): the leftover bits are ignored, as authenticator apps do, so a seed accepted
 * before the strict rule keeps producing the codes the site expects.
 */
export function decodeBase32(secret: string, { strict = true }: { readonly strict?: boolean } = {}): Uint8Array | null {
  if (!/^[A-Z2-7]+$/.test(secret) || (strict && !CANONICAL_TAILS.has(secret.length % 8))) return null;
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of secret) {
    buffer = (buffer << 5) | BASE32_ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  // The bits left over must be zero: two seeds that decode alike must be one seed.
  if (strict && (buffer & ((1 << bits) - 1)) !== 0) return null;
  return new Uint8Array(bytes);
}

export function encodeBase32(bytes: Uint8Array): string {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

/** A seed as people copy it: spaces, hyphens, lower case and `=` padding tolerated. */
function normalizeSeed(raw: string, strict: boolean): string | null {
  const seed = raw.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  const bytes = decodeBase32(seed, { strict });
  if (bytes === null || bytes.byteLength < MIN_SECRET_BYTES || bytes.byteLength > MAX_SECRET_BYTES) return null;
  return seed;
}

export type ParseTotpVerdict = { readonly ok: true; readonly totp: TotpParameters } | { readonly ok: false; readonly reason: 'totp_invalid' };

const INVALID: ParseTotpVerdict = { ok: false, reason: 'totp_invalid' };

/**
 * An `otpauth://totp/…` URI or a bare base32 seed → canonical parameters. HOTP (counter-based) is refused. Strict by
 * default (enrollment); `{ strict: false }` reads a seed already stored (the plane, when it computes codes).
 */
export function parseTotpSecret(raw: string, { strict = true }: { readonly strict?: boolean } = {}): ParseTotpVerdict {
  if (typeof raw !== 'string') return INVALID;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2_048) return INVALID;
  if (!/^otpauth:/i.test(trimmed)) {
    const secret = normalizeSeed(trimmed, strict);
    return secret === null ? INVALID : { ok: true, totp: { secret, algorithm: 'SHA1', digits: 6, period: 30 } };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return INVALID;
  }
  if (url.protocol !== 'otpauth:' || url.host.toLowerCase() !== 'totp') return INVALID;
  const secret = normalizeSeed(url.searchParams.get('secret') ?? '', strict);
  const algorithm = (url.searchParams.get('algorithm') ?? 'SHA1').toUpperCase();
  const digits = Number(url.searchParams.get('digits') ?? '6');
  const period = Number(url.searchParams.get('period') ?? '30');
  if (secret === null || !ALGORITHMS.includes(algorithm as TotpAlgorithm) || !DIGITS.includes(digits as TotpParameters['digits'])) return INVALID;
  if (!Number.isInteger(period) || period < MIN_PERIOD || period > MAX_PERIOD) return INVALID;
  return { ok: true, totp: { secret, algorithm: algorithm as TotpAlgorithm, digits: digits as TotpParameters['digits'], period } };
}

/** The one stored form: what `parseTotpSecret` reads back unchanged. */
export function encodeTotpSecret(totp: TotpParameters): string {
  return `otpauth://totp/PageSpace?secret=${totp.secret}&algorithm=${totp.algorithm}&digits=${totp.digits}&period=${totp.period}`;
}

/** RFC 4226 §5.3: the HOTP value of one counter. */
export function hotpCode({ totp, counter, hmac }: { readonly totp: TotpParameters; readonly counter: number; readonly hmac: TotpHmac }): string {
  const key = decodeBase32(totp.secret, { strict: false }) ?? new Uint8Array(0);
  const message = new Uint8Array(8);
  let value = counter;
  for (let index = 7; index >= 0; index -= 1) {
    message[index] = value % 256;
    value = Math.floor(value / 256);
  }
  const digest = hmac({ algorithm: totp.algorithm, key, message });
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary = ((digest[offset]! & 0x7f) << 24) | (digest[offset + 1]! << 16) | (digest[offset + 2]! << 8) | digest[offset + 3]!;
  return String(binary % 10 ** totp.digits).padStart(totp.digits, '0');
}

/** The codes for the step `now` falls in and the `steps - 1` after it, so a login a few seconds later still has a valid one. */
export function totpWindow({ totp, now, steps, hmac }: { readonly totp: TotpParameters; readonly now: number; readonly steps: number; readonly hmac: TotpHmac }): readonly TotpCode[] {
  const periodMs = totp.period * 1000;
  const first = Math.floor(now / periodMs);
  return Array.from({ length: Math.max(1, steps) }, (_, offset) => {
    const counter = first + offset;
    return { from: counter * periodMs, until: (counter + 1) * periodMs, code: hotpCode({ totp, counter, hmac }) };
  });
}

/** The code valid at `now`, or null when every code in the window has expired. */
export function codeAt({ codes, now }: { readonly codes: readonly TotpCode[]; readonly now: number }): string | null {
  return codes.find((code) => code.from <= now && now < code.until)?.code ?? null;
}
