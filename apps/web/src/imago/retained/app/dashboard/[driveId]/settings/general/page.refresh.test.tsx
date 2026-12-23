// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, typeInto, unmountAll } from '@/imago/ui/test-support/dom';
import { useDriveStore, type Drive } from '@/hooks/useDrive';

vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth: vi.fn(), patch: vi.fn() }));
vi.mock('@/imago/retained-adapters/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/imago/retained-adapters/navigation')>()),
  useParams: () => ({ driveId: 'd1' }),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/hooks/usePageTree', () => ({ usePageTree: () => ({ tree: [] }) }));
vi.mock('@/imago/retained/hooks/useDriveWallet', () => ({ useDriveWallet: () => ({ read: null, isLoading: false }) }));
vi.mock('@/imago/ui/settings/imago-access/imago-access-section', () => ({ ImagoAccessSection: () => null }));
vi.mock('@/hooks/useMyOrganizations', () => ({ useMyOrganizations: () => ({ organizations: [], orgById: () => null }) }));
vi.mock('@/imago/retained/components/common/PagePickerPopover', () => ({ PagePickerPopover: () => null }));
vi.mock('swr', () => ({
  useSWRConfig: () => ({ mutate: vi.fn() }),
  default: () => ({ data: undefined, mutate: vi.fn() }),
}));

const { default: GeneralSettingsPage } = await import('./page');

const drive: Drive = {
  id: 'd1', name: 'Design', slug: 'design', ownerId: 'u1', isOwned: true, isTrashed: false, trashedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};

afterEach(() => {
  unmountAll();
  useDriveStore.getState().reset();
});

test('a drive name typed but not saved, when the drive list is read again', () => {
  useDriveStore.setState({ drives: [drive], lastFetched: Date.now() });
  const root = mount(<GeneralSettingsPage />);
  const field = [...root.querySelectorAll('input')].find((input) => input.value === 'Design');
  if (field === undefined) throw new Error('the name field is missing');
  act(() => typeInto(field, 'Design team'));
  act(() => useDriveStore.setState({ drives: [{ ...drive, updatedAt: '2026-01-02T00:00:00.000Z' }] }));
  const afterRefresh = field.value;
  act(() => useDriveStore.setState({ drives: [{ ...drive, name: 'Brand' }] }));
  assert({
    given: 'the same name in the new list, then a rename made elsewhere',
    should: 'keep what was typed for the first, and show the new name for the second',
    actual: { afterRefresh, afterRename: field.value },
    expected: { afterRefresh: 'Design team', afterRename: 'Brand' },
  });
});
