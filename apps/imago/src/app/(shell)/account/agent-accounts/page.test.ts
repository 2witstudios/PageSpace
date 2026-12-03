import { afterEach, expect, it, vi } from 'vitest';
import { getURLFromRedirectError } from 'next/dist/client/components/redirect';
import { getViewer } from '@/lib/auth/get-viewer';
import Page from './page';

vi.mock('@/lib/auth/get-viewer', () => ({ getViewer: vi.fn() }));
afterEach(() => vi.unstubAllEnvs());

it('forwards the former Imago management route to Classic and preserves the connection outcome', async () => {
  vi.stubEnv('WEB_APP_URL', 'https://pagespace.test');
  const destination = await Page({ searchParams: Promise.resolve({ agentAccount: 'connected' }) }).catch(getURLFromRedirectError);
  expect(getViewer).toHaveBeenCalledOnce();
  expect(destination).toBe('https://pagespace.test/settings/agent-accounts?agentAccount=connected');
});
