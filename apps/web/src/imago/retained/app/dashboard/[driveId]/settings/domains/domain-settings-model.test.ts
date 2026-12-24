import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { dnsRecordsCopy, domainCountLabel, domainStatusLabel, imageUrlError, needsDnsRecords } from './domain-settings-model';

describe('domainStatusLabel', () => {
  test('a live certificate reads Secure, a domain waiting on DNS reads DNS not found', () => {
    assert({
      given: 'an active domain and a pending one',
      should: 'label the active row Secure and the pending row DNS not found',
      actual: [domainStatusLabel('active'), domainStatusLabel('pending')],
      expected: ['Secure', 'DNS not found'],
    });
  });

  test('every failure state has its own label', () => {
    assert({
      given: 'the failed, DNS failed, and SSL failed states',
      should: 'label each one distinctly',
      actual: [domainStatusLabel('failed'), domainStatusLabel('dns_failed'), domainStatusLabel('cert_failed')],
      expected: ['DNS failed', 'DNS failed', 'SSL failed'],
    });
  });
});

describe('needsDnsRecords', () => {
  test('a pending or failed domain opens its DNS record table by default', () => {
    assert({
      given: 'domains waiting on DNS, on their certificate, and an active one',
      should: 'open the records only while DNS is not found',
      actual: [needsDnsRecords('pending'), needsDnsRecords('failed'), needsDnsRecords('dns_failed'), needsDnsRecords('verified'), needsDnsRecords('provisioning'), needsDnsRecords('cert_failed'), needsDnsRecords('active')],
      expected: [true, true, true, false, false, false, false],
    });
  });
});

describe('dnsRecordsCopy', () => {
  test.each([
    ['pending', 'Verify DNS'],
    ['dns_failed', 'Re-check DNS'],
    ['failed', 'Re-check DNS'],
    ['verified', 'Provision SSL'],
    ['provisioning', 'Check SSL'],
    ['cert_failed', 'Retry SSL'],
  ] as const)('a %s domain is told to press %s', (status, button) => {
    const copy = dnsRecordsCopy(status, { count: 1, waitingOnOwnership: false });
    assert({
      given: `a ${status} domain with nothing else owed`,
      should: 'name the button its row shows, and ask for records only while DNS is not found',
      actual: [copy.next.includes(`lick ${button}`), copy.intro.startsWith('Add')],
      expected: [true, needsDnsRecords(status)],
    });
  });

  test('a certificate waiting on the ownership record', () => {
    const copy = dnsRecordsCopy('provisioning', { count: 2, waitingOnOwnership: true });
    assert({
      given: 'a provisioning domain that still owes its TXT record',
      should: 'ask for the records, then Check SSL',
      actual: [copy.intro, copy.next.includes('TXT record propagates, click Check SSL')],
      expected: ['Add these records at your DNS provider:', true],
    });
  });

  test('a live domain', () => {
    assert({
      given: 'an active domain',
      should: 'ask for nothing',
      actual: dnsRecordsCopy('active', { count: 1, waitingOnOwnership: false }),
      expected: { intro: 'Keep these records at your DNS provider:', next: 'Your domain is live.' },
    });
  });
});

describe('domainCountLabel', () => {
  test('reads "N of M on your plan"', () => {
    assert({
      given: 'two domains on a plan that allows three',
      should: 'read 2 of 3 on your plan',
      actual: domainCountLabel(2, 3),
      expected: '2 of 3 on your plan',
    });
  });
});

describe('imageUrlError', () => {
  test('an empty value is allowed, since it clears the setting', () => {
    assert({
      given: 'a blank favicon URL',
      should: 'report no error',
      actual: imageUrlError('   '),
      expected: null,
    });
  });

  test('a full https or http address passes', () => {
    assert({
      given: 'an https favicon URL and an http one',
      should: 'report no error for either',
      actual: [imageUrlError('https://cdn.example.test/mark.png'), imageUrlError('http://example.test/mark.ico')],
      expected: [null, null],
    });
  });

  test('a value that is not a full http or https address is reported inline', () => {
    assert({
      given: 'a bare hostname, a javascript: URL and a relative path',
      should: 'report the same message for each',
      actual: [
        imageUrlError('studio-mark.png'),
        imageUrlError('javascript:alert(1)'),
        imageUrlError('/mark.png'),
      ].map((error) => error !== null),
      expected: [true, true, true],
    });
  });
});
