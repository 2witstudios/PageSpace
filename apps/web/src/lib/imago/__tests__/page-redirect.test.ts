import { describe, it, expect } from 'vitest';
import {
  decideDashboardRoute,
  REAUTHENTICATE_PATH,
  type DashboardRequest,
} from '../dashboard-redirect';

const request = (overrides: Partial<DashboardRequest> = {}): DashboardRequest => ({
  pathname: '/dashboard',
  search: '',
  method: 'GET',
  imagoServed: true,
  ...overrides,
});

describe('decideDashboardRoute', () => {
  it.each([
    ['/dashboard', '', '/imago'],
    ['/dashboard/drive1/page1', '?conversationId=c1', '/imago/drive1/files/page1?conversationId=c1'],
    ['/settings/billing', '?success=1', '/imago/account/billing?success=1'],
    ['/orgs/org1/settings/billing', '', '/imago/orgs/org1/settings/billing'],
    ['/notifications', '', '/imago/notifications'],
    ['/account', '', '/imago/account/profile'],
  ])('given %s%s with Imago served, should redirect to %s', (pathname, search, location) => {
    expect(decideDashboardRoute(request({ pathname, search }))).toEqual({ kind: 'redirect', location });
  });

  it.each([
    ['a path with no screen of its own', '/dashboard/drive1/settings/unknown', '', '/imago/drive1/settings'],
    ['a Global Assistant conversation', '/dashboard', '?c=conv1', '/imago/c/conv1'],
    ['a leftover Classic link', '/dashboard', '?ui=classic', '/imago?ui=classic'],
  ])('given %s, should still leave classic', (_name, pathname, search, location) => {
    expect(decideDashboardRoute(request({ pathname, search }))).toEqual({ kind: 'redirect', location });
  });

  it.each([
    ['Imago is not served here', { imagoServed: false }],
    ['the path is not a classic page', { pathname: '/auth/signin' }],
    ['it asks for a file\'s bytes', { pathname: '/dashboard/drive1/file1/view' }],
    ['it is a POST', { method: 'POST' }],
  ])('given %s, should pass', (_name, overrides: Partial<DashboardRequest>) => {
    expect(decideDashboardRoute(request(overrides))).toEqual({ kind: 'pass' });
  });

  it.each([
    ['PageSpace', '/dashboard', '/imago'],
    ['PageSpace Coder', '/dashboard/agents', '/imago/account/agents'],
    ['a deep link in PageSpace', '/dashboard/drive1/page1', '/imago/drive1/files/page1'],
  ])('given the desktop app (%s), should send it to Imago (IMX-2.1)', (_name, pathname, location) => {
    expect(decideDashboardRoute(request({ pathname }))).toEqual({ kind: 'redirect', location });
  });

  it('given the desktop menu\'s "Edit permissions" page, should open the computer in Imago', () => {
    expect(
      decideDashboardRoute(request({ pathname: '/dashboard/drive1/settings/environments', search: '?env=env1' })),
    ).toEqual({ kind: 'redirect', location: '/imago/account/local-envs?env=env1' });
  });

  it.each([
    ['Imago is served', {}],
    ['Imago is not served', { imagoServed: false }],
  ])('given an emailed step-up link on /dashboard and %s, should finish it on its edge page', (_name, overrides: Partial<DashboardRequest>) => {
    expect(decideDashboardRoute(request({ search: '?reauthenticate=1', ...overrides }))).toEqual({
      kind: 'redirect',
      location: REAUTHENTICATE_PATH,
    });
  });
});
