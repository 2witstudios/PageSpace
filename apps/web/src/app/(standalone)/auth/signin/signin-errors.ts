/**
 * Copy for the `?error=` and `?onprem=` query params the sign-in page reacts to.
 * Shared by the classic sonner toasts and the v3 status pill so both show the same words.
 */

export interface SigninNotice {
  tone: 'danger' | 'info';
  text: string;
}

const SIGNIN_ERROR_NOTICES: Record<string, SigninNotice> = {
  access_denied: { tone: 'danger', text: 'Sign-in was cancelled. Please try again if you want to continue.' },
  oauth_error: { tone: 'danger', text: 'Sign-in failed. Please try again.' },
  rate_limit: { tone: 'danger', text: 'Too many login attempts. Please try again later.' },
  login_retry: { tone: 'danger', text: 'Your sign-in could not be completed. Please start again from this page.' },
  apple_login_retry: { tone: 'danger', text: 'Apple sign-in couldn\u2019t be completed. Please try again, or use Google or an email link to the same address.' },
  invalid_request: { tone: 'danger', text: 'Invalid request. Please try again.' },
  magic_link_expired: { tone: 'danger', text: 'Your sign-in link has expired. Please request a new one.' },
  magic_link_used: { tone: 'danger', text: 'This sign-in link has already been used. Please request a new one.' },
  account_suspended: { tone: 'danger', text: 'Your account has been suspended. Please contact support.' },
  invalid_token: { tone: 'danger', text: 'Invalid sign-in link. Please request a new one.' },
};

export function signinErrorNotice(error: string): SigninNotice {
  // Own-property check so a prototype key (e.g. ?error=constructor) can't resolve
  // to a built-in instead of falling through to the general message.
  if (Object.hasOwn(SIGNIN_ERROR_NOTICES, error)) return SIGNIN_ERROR_NOTICES[error];
  return { tone: 'danger', text: 'An error occurred during sign-in.' };
}

/**
 * Resolve a message for the desktop app's `auth-error` channel, which carries
 * either a known `?error=` code (from the auth-error deep link) or an already
 * composed full sentence (from a deep-link exchange refusal). A known code
 * becomes its sign-in copy; anything else — a full sentence — is returned
 * unchanged, so the words the deep link sent survive.
 */
export function signinErrorMessage(error: string): string {
  // Own-property check (see signinErrorNotice): a prototype key must fall
  // through to the raw string, not a built-in.
  return Object.hasOwn(SIGNIN_ERROR_NOTICES, error) ? SIGNIN_ERROR_NOTICES[error].text : error;
}

/** The single notice the v3 sign-in card shows at its top, or null when there is none. */
export function signinPillNotice(params: URLSearchParams): SigninNotice | null {
  const error = params.get('error');
  if (error) return signinErrorNotice(error);
  if (params.get('onprem') === 'contact_admin') {
    return { tone: 'info', text: 'Contact your administrator for an account.' };
  }
  return null;
}
