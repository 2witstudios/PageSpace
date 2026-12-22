// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ served: true, headers: new Headers() }));
vi.mock('next/headers', () => ({ headers: async () => mocks.headers }));
vi.mock('@pagespace/lib/imago/imago-routes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@pagespace/lib/imago/imago-routes')>()),
  isImagoServed: () => mocks.served,
}));
vi.mock('@/lib/auth/cookie-config', () => ({
  getSessionFromCookies: (cookie: string | null) => (cookie?.includes('session=') ? 'ps_sess' : null),
}));
vi.mock('../LeaveClassic', () => ({
  LeaveClassic: ({ hasSessionCookie }: { hasSessionCookie: boolean }) => <p>{`leaving, cookie ${hasSessionCookie}`}</p>,
}));

import { ClassicGate } from '../ClassicGate';

const CHROME = 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
const IOS_SHELL = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';

const show = async () => render(<>{await ClassicGate({ children: <p>classic</p> })}</>);

beforeEach(() => {
  mocks.served = true;
  mocks.headers = new Headers({ 'user-agent': CHROME, cookie: 'session=x' });
});

describe('ClassicGate', () => {
  it('never renders classic where Imago is served', async () => {
    await show();
    expect(screen.queryByText('classic')).toBeNull();
    expect(screen.getByText('leaving, cookie true')).toBeTruthy();
  });

  it('says when the request has no session cookie', async () => {
    mocks.headers = new Headers({ 'user-agent': CHROME });
    await show();
    expect(screen.getByText('leaving, cookie false')).toBeTruthy();
  });

  it('renders classic where Imago is not served (tenants, until IMX-3.10)', async () => {
    mocks.served = false;
    await show();
    expect(screen.getByText('classic')).toBeTruthy();
  });

  it('renders classic in the mobile shells (until IMX-2.2)', async () => {
    mocks.headers = new Headers({ 'user-agent': IOS_SHELL, cookie: 'session=x' });
    await show();
    expect(screen.getByText('classic')).toBeTruthy();
  });
});
