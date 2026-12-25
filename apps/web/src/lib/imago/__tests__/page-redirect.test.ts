import { describe, it, expect } from 'vitest';
import { pageRedirect, REAUTHENTICATE_PATH, type PageRequest } from '../page-redirect';

const request = (overrides: Partial<PageRequest> = {}): PageRequest => ({
  pathname: '/dashboard',
  search: '',
  method: 'GET',
  signsInHere: false,
  ...overrides,
});

describe('pageRedirect', () => {
  it.each([
    ['/dashboard', '', '/d'],
    ['/dashboard/drive1/page1', '?conversationId=c1', '/d/drive1/files/page1?conversationId=c1'],
    ['/dashboard/agents', '', '/account/agents'],
    ['/dashboard/drive1/settings/unknown', '', '/d/drive1/settings'],
    ['/dashboard/drive1/settings/environments', '?env=env1', '/account/local-envs?env=env1'],
    ['/dashboard', '?c=conv1', '/c/conv1'],
    ['/dashboard', '?ui=classic', '/d?ui=classic'],
    ['/settings/billing', '?success=1', '/account/billing?success=1'],
    ['/imago', '', '/d'],
    ['/imago/drive1/files/page1', '?a=b', '/d/drive1/files/page1?a=b'],
    ['/imago/account/billing', '', '/account/billing'],
    ['/orgs/org1', '', '/orgs/org1/settings'],
  ])('given %s%s, should move it for good to %s', (pathname, search, location) => {
    expect(pageRedirect(request({ pathname, search }))).toMatchObject({ location, permanent: true });
  });

  it.each([
    ['/imago', true],
    ['/imago/drive1/files/page1', true],
    ['/imago/orgs/org1', true],
    ['/settings/billing', true],
    ['/dashboard', false],
    ['/dashboard/drive1/page1', false],
    ['/orgs/org1', false],
  ])('given %s, should let a browser keep the answer: %s (IMX-4.15)', (pathname, cacheable) => {
    expect(pageRedirect(request({ pathname }))).toMatchObject({ permanent: true, cacheable });
  });

  it('given the root, should open Imago\'s home for now, never for good: it is the marketing site\'s', () => {
    expect(pageRedirect(request({ pathname: '/', search: '?ref=x' }))).toEqual({ location: '/d?ref=x', permanent: false, cacheable: false });
  });

  it('given an emailed step-up link on /dashboard, should finish it on its edge page', () => {
    expect(pageRedirect(request({ search: '?reauthenticate=1' }))).toEqual({ location: REAUTHENTICATE_PATH, permanent: false, cacheable: false });
  });

  it.each<[string, Partial<PageRequest>]>([
    ['the address has not moved', { pathname: '/d/drive1' }],
    ['the address is a fixed area', { pathname: '/account' }],
    ['the page is not Imago\'s', { pathname: '/activate' }],
    ['it asks for a file\'s bytes', { pathname: '/dashboard/drive1/file1/view' }],
    ['it is a POST', { method: 'POST' }],
    ['sign-in renders in place there', { signsInHere: true }],
    ['sign-in renders in place on a step-up link', { signsInHere: true, search: '?reauthenticate=1' }],
  ])('given %s, should serve it where it is', (_name, overrides) => {
    expect(pageRedirect(request(overrides))).toBeNull();
  });
});
