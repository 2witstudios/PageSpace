// @vitest-environment jsdom
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { SWRConfig } from 'swr';
import { useEditingStore } from '@/imago/retained/stores/useEditingStore';

const { fetchJSON, post, owned } = vi.hoisted(() => ({ fetchJSON: vi.fn(), post: vi.fn(), owned: { names: ['Product'] } }));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/imago/retained/lib/auth/auth-fetch', async (original) => ({
  ...(await original<typeof import('@/imago/retained/lib/auth/auth-fetch')>()),
  fetchJSON,
  post,
}));
vi.mock('@/imago/retained/hooks/useDrive', () => ({
  useDriveStore: (select: (state: unknown) => unknown) => select({ drives: [], fetchDrives: vi.fn() }),
}));
vi.mock('@/imago/retained/components/orgs/OrgSettingsShell', () => ({
  OrgSettingsShell: ({ children }: { children: (context: unknown) => ReactNode }) =>
    children({ orgId: 'org-1', orgName: 'Northwind', role: 'OWNER', lapsed: false }),
  PausedWhileUnpaid: () => null,
}));

import OrgDrivesPage from './page';

const drive = (name: string) => ({
  id: name, name, slug: name, orgVisibility: 'RESTRICTED', lead: { id: 'lead', name: 'Lee', image: null }, joined: true, joinRequest: null, canRequest: false,
});
const answer = (url: string) => {
  if (url.endsWith('/drives')) return { drives: owned.names.map(drive) };
  return { drives: [], usage: [], policies: { openDriveRoleFloor: 'view' } };
};
const listed = () => ['Product', 'Launch'].filter((name) => screen.queryByRole('combobox', { name: `Visibility of ${name}` }) !== null);

afterEach(() => {
  cleanup();
  useEditingStore.getState().clearAllSessions();
});

describe('creating a drive from Settings > Drives (IMX-3.28)', () => {
  test('a drive just created', async () => {
    fetchJSON.mockImplementation(async (url: string) => answer(url));
    post.mockImplementation(async () => {
      owned.names = ['Product', 'Launch'];
      return { id: 'Launch' };
    });
    render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}><OrgDrivesPage /></SWRConfig>);
    await screen.findByRole('combobox', { name: 'Visibility of Product' });
    const before = listed();
    fireEvent.click(screen.getByRole('button', { name: 'New drive' }));
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Launch' } });
    const whileOpen = useEditingStore.getState().isAnyEditing();
    fireEvent.click(screen.getByRole('button', { name: 'Create drive' }));
    await waitFor(() => {
      if (screen.queryByRole('dialog') !== null) throw new Error('dialog still open');
    });
    await waitFor(() => {
      if (listed().length < 2) throw new Error('not listed yet');
    }).catch(() => undefined);
    assert({
      given: 'a drive created from the dialog, which pauses reads while it is open',
      should: 'list it without a reload, and leave nothing marked as being edited',
      actual: { before, whileOpen, after: listed(), editing: useEditingStore.getState().isAnyEditing() },
      expected: { before: ['Product'], whileOpen: true, after: ['Product', 'Launch'], editing: false },
    });
  });
});
