import type { AnyInviteErrorCode } from './native-invite-acceptance';

/** Sign-in puts the reason an invite could not be used here, on the address the person lands on. */
export const INVITE_ERROR_PARAM = 'inviteError';

const MESSAGES: Record<AnyInviteErrorCode, string> = {
  TOKEN_NOT_FOUND: 'That invite can’t be found. Ask the person who invited you to send a new one.',
  TOKEN_EXPIRED: 'That invite has expired. Ask the person who invited you to send a new one.',
  TOKEN_CONSUMED: 'That invite has already been used. If it wasn’t you, ask the person who invited you to send a new one.',
  EMAIL_MISMATCH: 'That invite was sent to a different email address. Sign in with that address to accept it.',
  ALREADY_MEMBER: 'You’re already a member of the drive you were invited to.',
  ALREADY_HAS_PERMISSION: 'You already have access to the page you were invited to.',
  ALREADY_CONNECTED: 'You’re already connected with the person who invited you.',
  ACCOUNT_SUSPENDED: 'Your account is suspended, so you can’t accept that invite.',
  GUEST_POLICY: 'That organization doesn’t allow guests, so you can’t accept the invite.',
  GUEST_APPROVAL_PENDING: 'An owner or admin of that organization has to approve you before you can join.',
  ORG_LAPSED: 'That organization’s plan has lapsed. The invite will work again once they renew it.',
};

const isInviteErrorCode = (code: string): code is AnyInviteErrorCode => Object.hasOwn(MESSAGES, code);

/** The sentence for a code from an address. Null for anything that is not one of ours, so an address can't put words on screen. */
export const inviteErrorMessage = (code: string | null | undefined): string | null =>
  code && isInviteErrorCode(code) ? MESSAGES[code] : null;

/** `path` with the reason on it, when there is one we know. The invite page finds out and says why itself. */
export function withInviteError(path: string, code: string | null | undefined): string {
  if (!code || !isInviteErrorCode(code) || path.startsWith('/invite/')) return path;
  const [address, hash] = path.split(/#(.*)/s, 2);
  return `${address}${address.includes('?') ? '&' : '?'}${INVITE_ERROR_PARAM}=${code}${hash === undefined ? '' : `#${hash}`}`;
}
