/**
 * `decidePasswordAccount` — what a person asked a website login to be, as a
 * verdict, before anything touches the database or the plane (slice 4). Pure.
 *
 * - The SITES: one or more https origins (the one origin rule,
 *   `normalizeOrigin`), each once, sorted. The browser fills the login only
 *   on a page whose top-level origin is one of them.
 * - The USERNAME is shown on the account (`username@site`); it is not secret.
 * - The PASSWORD goes to the plane once and is never echoed. It must be at
 *   least four characters: shorter values cannot be scrubbed from what the
 *   browser returns without shredding ordinary text (`redactKnownValues`).
 * - An optional TOTP setup — an `otpauth://totp/…` URI or a base32 seed —
 *   normalized to its canonical stored form (`parseTotpSecret`).
 * - The acknowledgment (Λ3): a dedicated agent account by default; a personal
 *   login only with the explicit tick.
 *
 * There is no standing policy: a login is `privilege/browser.login`, which
 * always asks (with step-up).
 */
import type { AccountAcknowledgment } from '@pagespace/db/schema/agent-accounts';
import type { CanonicalOrigin } from '../canonical-request';
import type { SecretMaterialByKind } from '../store/store-adapter';
import type { LoginOwnership } from '../decide-acknowledgment';
import type { NormalizeOriginVerdict } from '../normalize-origin';
import { decideAcknowledgment } from '../decide-acknowledgment';
import { MAX_ACCOUNT_NAME_LENGTH } from '../decide-account-creation';
import { normalizeOrigin } from '../normalize-origin';
import { encodeTotpSecret, parseTotpSecret } from './totp';

export const MAX_LOGIN_ORIGINS = 10;
export const MIN_PASSWORD_LENGTH = 4;
export const MAX_PASSWORD_LENGTH = 1_024;
export const MAX_USERNAME_LENGTH = 256;
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;

export type PasswordAccountInput = {
  readonly name: string;
  readonly allowedOrigins: readonly string[];
  readonly username: string;
  readonly password: string;
  /** An `otpauth://totp/…` URI or a base32 seed; null or '' = none. */
  readonly totp: string | null;
  readonly ownership: LoginOwnership;
  readonly acknowledged: boolean;
};

export type PasswordAccountDraft = {
  readonly kind: 'password';
  readonly name: string;
  readonly allowedOrigins: readonly CanonicalOrigin[];
  readonly acknowledgment: AccountAcknowledgment;
  readonly approvalPolicy: null;
  /** Shown as `username@site`; the only part of the login the row keeps. */
  readonly loginName: string;
};

export type PasswordAccountRefusal =
  | { readonly ok: false; readonly reason: 'name_invalid' | 'origins_empty' | 'origins_too_many' | 'username_invalid' | 'password_invalid' | 'totp_invalid' | 'acknowledgment_required' }
  | { readonly ok: false; readonly reason: 'origin_invalid'; readonly index: number; readonly rule: Extract<NormalizeOriginVerdict, { readonly ok: false }>['reason'] };

/** The material is returned beside the draft, never inside it: a draft reaches the database, the material only the plane. */
export type PasswordAccountVerdict = { readonly ok: true; readonly draft: PasswordAccountDraft; readonly material: SecretMaterialByKind['password'] } | PasswordAccountRefusal;

export function decidePasswordAccount({ input }: { readonly input: PasswordAccountInput }): PasswordAccountVerdict {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length === 0 || name.length > MAX_ACCOUNT_NAME_LENGTH || CONTROL_CHAR_RE.test(name)) return { ok: false, reason: 'name_invalid' };

  if (!Array.isArray(input.allowedOrigins) || input.allowedOrigins.length === 0) return { ok: false, reason: 'origins_empty' };
  if (input.allowedOrigins.length > MAX_LOGIN_ORIGINS) return { ok: false, reason: 'origins_too_many' };
  const origins = new Set<CanonicalOrigin>();
  for (let index = 0; index < input.allowedOrigins.length; index += 1) {
    const verdict = normalizeOrigin({ raw: input.allowedOrigins[index]! });
    if (!verdict.ok) return { ok: false, reason: 'origin_invalid', index, rule: verdict.reason };
    origins.add(verdict.origin);
  }

  const username = typeof input.username === 'string' ? input.username.trim() : '';
  if (username.length === 0 || username.length > MAX_USERNAME_LENGTH || CONTROL_CHAR_RE.test(username)) return { ok: false, reason: 'username_invalid' };

  // The password is taken exactly as typed (leading and trailing spaces are part of it).
  const { password } = input;
  if (typeof password !== 'string' || password.trim().length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH || CONTROL_CHAR_RE.test(password)) return { ok: false, reason: 'password_invalid' };

  let totpSecret: string | null = null;
  if (input.totp !== null && input.totp !== undefined && input.totp.trim() !== '') {
    const parsed = parseTotpSecret(input.totp);
    if (!parsed.ok) return parsed;
    totpSecret = encodeTotpSecret(parsed.totp);
  }

  const acknowledgment = decideAcknowledgment({ kind: 'password', ownership: input.ownership, acknowledged: input.acknowledged });
  if (!acknowledgment.ok) return { ok: false, reason: 'acknowledgment_required' };

  return {
    ok: true,
    draft: { kind: 'password', name, allowedOrigins: [...origins].sort(), acknowledgment: acknowledgment.acknowledgment, approvalPolicy: null, loginName: username },
    material: { username, password, totpSecret },
  };
}
