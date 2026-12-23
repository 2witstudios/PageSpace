// @vitest-environment jsdom
import { act, type ComponentType } from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { mount, unmountAll } from '@/imago/ui/test-support/dom';
import { useDriveStore, type Drive } from '@/hooks/useDrive';
import { useAuthStore } from '@/stores/useAuthStore';

vi.mock('@/lib/auth/auth-fetch', () => {
  const waiting = () => new Promise(() => {});
  return { fetchWithAuth: waiting, patch: waiting, post: waiting, del: waiting, put: waiting, fetchJSON: waiting };
});
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/imago/retained-adapters/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/imago/retained-adapters/navigation')>()),
  useParams: () => ({ driveId: 'd1' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const drive: Drive = {
  id: 'd1', name: 'Design', slug: 'design', ownerId: 'u1', isOwned: true, isTrashed: false, trashedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};

beforeEach(() => {
  useDriveStore.setState({ drives: [drive], lastFetched: Date.now(), isLoading: false });
  useAuthStore.setState({ user: { id: 'u1', name: 'Ada', email: null }, isAuthenticated: true, isLoading: false, hasHydrated: true, lastAuthCheck: Date.now() });
});
afterEach(() => {
  unmountAll();
  useDriveStore.getState().reset();
});

const PAGES: ReadonlyArray<readonly [string, () => Promise<{ default: ComponentType }>]> = [
  ['Members', () => import('./members/page')],
  ['Workflows', () => import('./workflows/page')],
  ['General', () => import('./settings/general/page')],
  ['Context', () => import('./settings/context/page')],
  ['Roles', () => import('./settings/roles/page')],
  ['Integrations', () => import('./settings/integrations/page')],
  ['Domains', () => import('./settings/domains/page')],
  ['Commands', () => import('./settings/commands/page')],
  ['Backups', () => import('./settings/backups/page')],
  ['Danger zone', () => import('./settings/danger/page')],
];

test.each(PAGES)('%s, while the drive list is read again', async (_name, load) => {
  const { default: Page } = await load();
  const root = mount(<ImagoSWRProvider><Page /></ImagoSWRProvider>);
  const before = [...root.querySelectorAll('*')];
  act(() => useDriveStore.setState({ isLoading: true }));
  assert({
    given: 'a page open on a loaded drive, and a new read of the drive list',
    should: 'keep the page as it was, with whatever was typed in it',
    actual: before.length > 0 && before.every((element) => element.isConnected),
    expected: true,
  });
});
