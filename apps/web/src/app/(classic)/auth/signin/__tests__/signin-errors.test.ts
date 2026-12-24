import { describe, it, expect } from 'vitest';
import { signinErrorNotice, signinPillNotice } from '../signin-errors';

describe('signinErrorNotice', () => {
  it('explains an incomplete web OAuth sign-in and asks the person to start again here', () => {
    const notice = signinErrorNotice('login_retry');
    expect(notice.tone).toBe('danger');
    expect(notice.text).toBe(
      'Your sign-in could not be completed. Please start again from this page.',
    );
  });

  it('offers trying Apple again (expired cookie is the common case) or Google / an email link', () => {
    const notice = signinErrorNotice('apple_login_retry');
    expect(notice.tone).toBe('danger');
    expect(notice.text).toBe(
      'Apple sign-in couldn\u2019t be completed. Please try again, or use Google or an email link to the same address.',
    );
  });

  it('names no provider for a cancelled OAuth sign-in (shared by Google and Apple)', () => {
    const notice = signinErrorNotice('access_denied');
    expect(notice.text).toBe('Sign-in was cancelled. Please try again if you want to continue.');
    expect(notice.text).not.toMatch(/Google|Apple/);
  });

  it('names no provider for a failed OAuth sign-in (shared by Google and Apple)', () => {
    const notice = signinErrorNotice('oauth_error');
    expect(notice.text).toBe('Sign-in failed. Please try again.');
    expect(notice.text).not.toMatch(/Google|Apple/);
  });

  it('falls back to a generic message for an unknown error code', () => {
    expect(signinErrorNotice('something_else').text).toBe('An error occurred during sign-in.');
  });
});

describe('signinPillNotice', () => {
  it('surfaces the login_retry notice from the error query param', () => {
    const notice = signinPillNotice(new URLSearchParams('error=login_retry'));
    expect(notice?.text).toBe(
      'Your sign-in could not be completed. Please start again from this page.',
    );
  });

  it('returns null when there is no error or onprem param', () => {
    expect(signinPillNotice(new URLSearchParams(''))).toBeNull();
  });
});
