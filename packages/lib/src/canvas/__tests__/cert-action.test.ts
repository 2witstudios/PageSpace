import { describe, it, expect } from 'vitest';
import { nextCertAction, certActionToDbStatus, isCertEligible, isServingStatus } from '../cert-action';
import type { FlyCertResponse } from '../cert-action';

const ok = (configured: boolean): FlyCertResponse => ({ ok: true, configured });
const err = (error: string): FlyCertResponse => ({ ok: false, error });

describe('nextCertAction', () => {
  describe('verified → provision', () => {
    it('returns provision when domain is verified and cert not yet configured', () => {
      const action = nextCertAction('verified', ok(false));
      expect(action.action).toBe('provision');
    });

    it('returns mark-active when domain is verified and cert already configured', () => {
      const action = nextCertAction('verified', ok(true));
      expect(action.action).toBe('mark-active');
    });
  });

  describe('cert_failed → retry provision', () => {
    it('returns provision when domain is cert_failed and cert not yet configured', () => {
      const action = nextCertAction('cert_failed', ok(false));
      expect(action.action).toBe('provision');
    });

    it('returns mark-active when domain is cert_failed and cert is now configured', () => {
      const action = nextCertAction('cert_failed', ok(true));
      expect(action.action).toBe('mark-active');
    });
  });

  describe('provisioning + pending → poll', () => {
    it('returns poll-again when domain is provisioning and cert not yet configured', () => {
      const action = nextCertAction('provisioning', ok(false));
      expect(action.action).toBe('poll-again');
    });

    it('returns mark-active when domain is provisioning and cert is now configured', () => {
      const action = nextCertAction('provisioning', ok(true));
      expect(action.action).toBe('mark-active');
    });
  });

  describe('active → re-check', () => {
    it('returns mark-active when domain is active and cert remains configured', () => {
      const action = nextCertAction('active', ok(true));
      expect(action.action).toBe('mark-active');
    });

    it('returns poll-again when domain is active but cert is no longer configured', () => {
      const action = nextCertAction('active', ok(false));
      expect(action.action).toBe('poll-again');
    });
  });

  describe('Fly error → mark-failed', () => {
    it('returns mark-failed with reason when Fly returns an error for verified domain', () => {
      const action = nextCertAction('verified', err('Fly API timeout'));
      expect(action.action).toBe('mark-failed');
      if (action.action === 'mark-failed') {
        expect(action.reason).toMatch(/Fly API timeout/);
      }
    });

    it('returns mark-failed when Fly returns an error for provisioning domain', () => {
      const action = nextCertAction('provisioning', err('certificate not found'));
      expect(action.action).toBe('mark-failed');
      if (action.action === 'mark-failed') {
        expect(action.reason).toMatch(/certificate not found/);
      }
    });

    it('returns mark-failed with generic message when error string is empty', () => {
      const action = nextCertAction('verified', err(''));
      expect(action.action).toBe('mark-failed');
      if (action.action === 'mark-failed') {
        expect(action.reason).toBeTruthy();
      }
    });
  });
});

describe('certActionToDbStatus', () => {
  it('provision action maps to provisioning DB status', () => {
    expect(certActionToDbStatus({ action: 'provision' })).toBe('provisioning');
  });

  it('poll-again action maps to provisioning DB status', () => {
    expect(certActionToDbStatus({ action: 'poll-again' })).toBe('provisioning');
  });

  it('mark-active action maps to active DB status', () => {
    expect(certActionToDbStatus({ action: 'mark-active' })).toBe('active');
  });

  it('mark-failed action maps to cert_failed DB status', () => {
    expect(certActionToDbStatus({ action: 'mark-failed', reason: 'boom' })).toBe('cert_failed');
  });

  it('blocked-on-ownership maps to provisioning, NOT cert_failed', () => {
    // The domain is fine and the cert will issue the moment the record appears.
    // Mapping this to cert_failed would clear the mirrored prefix of a working
    // site because its customer had not yet been told to add a TXT record.
    expect(certActionToDbStatus({ action: 'blocked-on-ownership', reason: 'add a TXT' })).toBe(
      'provisioning',
    );
  });
});

describe('isCertEligible', () => {
  it('returns true for verified', () => expect(isCertEligible('verified')).toBe(true));
  it('returns true for provisioning', () => expect(isCertEligible('provisioning')).toBe(true));
  it('returns true for active', () => expect(isCertEligible('active')).toBe(true));
  it('returns true for cert_failed', () => expect(isCertEligible('cert_failed')).toBe(true));
  it('returns false for pending', () => expect(isCertEligible('pending')).toBe(false));
  it('returns false for dns_failed', () => expect(isCertEligible('dns_failed')).toBe(false));
  it('returns false for failed (legacy)', () => expect(isCertEligible('failed')).toBe(false));
});

describe('isServingStatus', () => {
  // Serving = DNS-confirmed host that should hold mirrored content, independent
  // of cert state. Asserted for EVERY status value in the enum.
  it('returns true for verified', () => expect(isServingStatus('verified')).toBe(true));
  it('returns true for provisioning', () => expect(isServingStatus('provisioning')).toBe(true));
  it('returns true for active', () => expect(isServingStatus('active')).toBe(true));
  it('returns false for pending', () => expect(isServingStatus('pending')).toBe(false));
  it('returns false for dns_failed', () => expect(isServingStatus('dns_failed')).toBe(false));
  it('returns false for cert_failed', () => expect(isServingStatus('cert_failed')).toBe(false));
  it('returns false for failed (legacy)', () => expect(isServingStatus('failed')).toBe(false));
  it('returns false for an unknown status', () => expect(isServingStatus('bogus')).toBe(false));
});

describe('nextCertAction — ownership pre-validation', () => {
  const requirement = {
    name: '_fly-ownership.docs.acme.com',
    appValue: 'app-ABC',
    orgValue: 'org-XYZ',
  };

  it('given no pre-validation was run, should behave exactly as before it existed', () => {
    // The default argument is the compatibility contract: a caller that does not
    // resolve DNS must get the answer it always got.
    expect(nextCertAction('verified', ok(false))).toEqual({ action: 'provision' });
    expect(nextCertAction('provisioning', ok(false))).toEqual({ action: 'poll-again' });
  });

  it.each([
    ['missing', { state: 'missing' as const, expected: requirement }],
    ['mismatched', { state: 'mismatched' as const, expected: requirement, found: ['app-WRONG'] }],
    [
      'misplaced',
      {
        state: 'misplaced' as const,
        expected: requirement,
        foundAt: '_fly-ownership.docs.acme.com.acme.com',
        found: ['app-ABC'],
      },
    ],
  ])('given the ownership record is %s, should report what is blocking rather than poll blindly', (_l, ownership) => {
    const action = nextCertAction('provisioning', ok(false), ownership);
    expect(action.action).toBe('blocked-on-ownership');
    if (action.action !== 'blocked-on-ownership') throw new Error('expected blocked-on-ownership');
    expect(action.reason).toContain('_fly-ownership.docs.acme.com');
  });

  it.each([
    ['satisfied', { state: 'satisfied' as const }],
    ['not_required', { state: 'not_required' as const }],
  ])('given ownership is %s, should fall through to the ordinary decision', (_l, ownership) => {
    expect(nextCertAction('provisioning', ok(false), ownership)).toEqual({ action: 'poll-again' });
    expect(nextCertAction('verified', ok(false), ownership)).toEqual({ action: 'provision' });
  });

  it('given a LIVE certificate, should mark it active whatever the record says', () => {
    // A live cert is live; ownership is a precondition for issuance, not a
    // condition of serving. Checking ownership first would un-activate a
    // working certificate whose customer later deleted the TXT record.
    expect(
      nextCertAction('provisioning', ok(true), { state: 'missing', expected: requirement }),
    ).toEqual({ action: 'mark-active' });
  });

  it('given a Fly error, should still mark failed rather than blame the record', () => {
    const action = nextCertAction('verified', err('Fly API timeout'), {
      state: 'missing',
      expected: requirement,
    });
    expect(action).toEqual({ action: 'mark-failed', reason: 'Fly API timeout' });
  });
});
