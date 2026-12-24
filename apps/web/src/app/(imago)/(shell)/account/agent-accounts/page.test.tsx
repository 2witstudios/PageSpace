import { beforeEach, describe, expect, it, vi } from 'vitest';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';
import RetainedPage from '@/imago/retained/app/settings/agent-accounts/page';
import { getViewer } from '@/imago/lib/auth/get-viewer';
import Page from './page';

vi.mock('@/imago/lib/auth/get-viewer', () => ({ getViewer: vi.fn() }));
vi.mock('@/imago/retained/app/settings/agent-accounts/page', () => ({ default: function AgentAccountsSettings() { return null; } }));

beforeEach(() => vi.resetAllMocks());

describe('the agent accounts route', () => {
  it('renders the agent accounts screen inside Imago once the viewer is signed in, never a redirect to classic', async () => {
    const viewer = Promise.withResolvers<Awaited<ReturnType<typeof getViewer>>>();
    vi.mocked(getViewer).mockReturnValueOnce(viewer.promise);
    const rendered = vi.fn();
    const page = Page({}).then(rendered);
    await Promise.resolve();
    expect(rendered).not.toHaveBeenCalled();

    viewer.resolve({ userId: 'u1', sessionId: 's1', role: 'user', actor: credentialActor('u1', null) });
    await page;
    expect(rendered.mock.calls[0][0].type).toBe(RetainedPage);
  });

  it('propagates the sign-in redirect before rendering any credentials', async () => {
    const redirect = new Error('NEXT_REDIRECT');
    vi.mocked(getViewer).mockRejectedValueOnce(redirect);
    await expect(Page({})).rejects.toBe(redirect);
  });
});
