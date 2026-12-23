// @vitest-environment jsdom
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { useEditingStore } from '@/imago/retained/stores/useEditingStore';

const { fetchJSON, post, requested } = vi.hoisted(() => ({ fetchJSON: vi.fn(), post: vi.fn(), requested: { ids: [] as string[] } }));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/imago/retained-adapters/navigation', async (original) => ({
  ...(await original<typeof import('@/imago/retained-adapters/navigation')>()),
  useParams: () => ({ orgId: 'org-1' }),
}));
vi.mock('@/imago/retained/lib/auth/auth-fetch', async (original) => ({
  ...(await original<typeof import('@/imago/retained/lib/auth/auth-fetch')>()),
  fetchJSON,
  post,
}));
vi.mock('@/imago/retained/stores/useSocketStore', () => ({
  useSocketStore: (select: (state: unknown) => unknown) => select({ connect: () => undefined, socket: null }),
}));

import OrgDrivesDirectoryPage from './page';

const drive = (id: string, name: string) => ({
  id, name, slug: id, orgVisibility: 'RESTRICTED', lead: { id: 'lead', name: 'Lee', image: null },
  joined: false, joinRequest: requested.ids.includes(id) ? 'pending' : null, canRequest: true,
});

afterEach(() => {
  cleanup();
  useEditingStore.getState().clearAllSessions();
});

describe('asking to join from the org Drives page (IMX-3.27)', () => {
  test('a request just sent', async () => {
    fetchJSON.mockImplementation(async (url: string) =>
      (url === '/api/orgs/org-1'
        ? { organization: { id: 'org-1', name: 'Northwind' }, viewer: { userId: 'me', role: 'MEMBER' } }
        : { drives: [drive('product', 'Product'), drive('finance', 'Finance')] }));
    post.mockImplementation(async () => {
      requested.ids = ['product'];
      return { request: { id: 'r1' } };
    });
    render(<SWRConfig value={{ provider: () => new Map() }}><OrgDrivesDirectoryPage /></SWRConfig>);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Ask to join' }))[0]);
    const whileOpen = useEditingStore.getState().isAnyEditing();
    fireEvent.click(await screen.findByRole('button', { name: 'Send request' }));
    await waitFor(() => {
      if (screen.queryByRole('dialog') !== null) throw new Error('dialog still open');
    });
    const rows = screen.getAllByRole('listitem').map((row) => [row.textContent?.includes('Product') ? 'Product' : 'Finance', row.textContent?.includes('Requested')]);
    assert({
      given: 'a request sent from the dialog, which pauses reads while it is open',
      should: 'show Requested on that drive alone, without a reload',
      actual: { whileOpen, rows },
      expected: { whileOpen: true, rows: [['Product', true], ['Finance', false]] },
    });
  });
});
