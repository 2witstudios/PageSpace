// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { click, mount, typeInto, unmountAll } from '@/imago/ui/test-support/dom';
import { useDriveStore, type Drive } from '@/hooks/useDrive';
import { useEditingStore } from '@/stores/useEditingStore';

const fake = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), patch: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => fake);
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
  fake.patch.mockReset();
  fake.fetchWithAuth.mockReset();
});

const rename = (name: string) => act(() => useDriveStore.setState({ drives: [{ ...drive, name }] }));

const open = () => {
  useDriveStore.setState({ drives: [drive], lastFetched: Date.now() });
  const root = mount(<GeneralSettingsPage />);
  const field = root.querySelector<HTMLInputElement>('#drive-name');
  const save = [...root.querySelectorAll('button')].find((button) => button.textContent === 'Save');
  if (field === null || save === undefined) throw new Error('the name field is missing');
  return { field, save };
};

test('a drive name typed but not saved, when the drive list is read again', () => {
  const { field } = open();
  act(() => typeInto(field, 'Design team'));
  rename('Design');
  const afterRefresh = field.value;
  rename('Brand');
  assert({
    given: 'the same name in the new list, then a rename made elsewhere',
    should: 'keep what was typed both times',
    actual: { afterRefresh, afterRename: field.value },
    expected: { afterRefresh: 'Design team', afterRename: 'Design team' },
  });
});

test('a drive name nobody changed here, when the drive is renamed elsewhere', () => {
  const { field, save } = open();
  act(() => field.focus());
  const editing = useEditingStore.getState().isAnyEditing();
  rename('Brand');
  act(() => save.click());
  assert({
    given: 'the field focused but not typed in, a rename elsewhere, then Save',
    should: 'show the new name, and not write the old one back',
    actual: { editing, shown: field.value, saveDisabled: save.disabled, sent: fake.patch.mock.calls },
    expected: { editing: true, shown: 'Brand', saveDisabled: true, sent: [] },
  });
});

test('saving a typed name', async () => {
  const { field, save } = open();
  fake.patch.mockResolvedValueOnce({});
  act(() => typeInto(field, ' Design team '));
  await act(async () => click(save));
  const afterSave = { shown: field.value, stored: useDriveStore.getState().drives[0]?.name };
  rename('Brand');
  assert({
    given: 'a new name saved, then a rename made elsewhere',
    should: 'send the name only, show it at once, and follow later renames again',
    actual: { sent: fake.patch.mock.calls, afterSave, afterRename: field.value },
    expected: {
      sent: [['/api/drives/d1', { name: 'Design team' }]],
      afterSave: { shown: 'Design team', stored: 'Design team' },
      afterRename: 'Brand',
    },
  });
});

test('a name that could not be saved', async () => {
  const { field, save } = open();
  fake.patch.mockRejectedValueOnce(new Error('offline'));
  act(() => typeInto(field, 'Design team'));
  await act(async () => click(save));
  assert({
    given: 'a refused save',
    should: 'keep what was typed, ready to save again',
    actual: { shown: field.value, saveDisabled: save.disabled },
    expected: { shown: 'Design team', saveDisabled: false },
  });
});

test('the old name typed back while a rename is saving', async () => {
  const { field, save } = open();
  let saved = () => {};
  fake.patch.mockReturnValueOnce(new Promise<void>((resolve) => { saved = resolve; }));
  act(() => typeInto(field, 'Brand'));
  act(() => click(save));
  act(() => typeInto(field, 'Design'));
  await act(async () => saved());
  assert({
    given: 'the old name typed again before the rename was saved',
    should: 'keep it, ready to save',
    actual: { shown: field.value, stored: useDriveStore.getState().drives[0]?.name, saveDisabled: save.disabled },
    expected: { shown: 'Design', stored: 'Brand', saveDisabled: false },
  });
});

test('the old name typed back while a rename is saving that then fails', async () => {
  const { field, save } = open();
  let failed = () => {};
  fake.patch.mockReturnValueOnce(new Promise<void>((_resolve, reject) => { failed = () => reject(new Error('offline')); }));
  act(() => typeInto(field, 'Brand'));
  act(() => click(save));
  act(() => typeInto(field, 'Design'));
  await act(async () => failed());
  rename('Studio');
  assert({
    given: 'the name the drive still has, then a rename made elsewhere',
    should: 'follow the rename',
    actual: { shown: field.value, saveDisabled: save.disabled },
    expected: { shown: 'Studio', saveDisabled: true },
  });
});

test('a space typed after the old name while a rename is saving that then fails', async () => {
  const { field, save } = open();
  let failed = () => {};
  fake.patch.mockReturnValueOnce(new Promise<void>((_resolve, reject) => { failed = () => reject(new Error('offline')); }));
  act(() => typeInto(field, 'Brand'));
  act(() => click(save));
  act(() => field.focus());
  act(() => typeInto(field, 'Design '));
  await act(async () => failed());
  assert({
    given: 'the field still being typed in',
    should: 'keep the space',
    actual: field.value,
    expected: 'Design ',
  });
});

test('only a space typed after the name', () => {
  const { field, save } = open();
  act(() => field.focus());
  act(() => typeInto(field, 'Design '));
  act(() => field.blur());
  rename('Brand');
  assert({
    given: 'the field left, then a rename made elsewhere',
    should: 'follow the rename, with nothing to save',
    actual: { shown: field.value, saveDisabled: save.disabled },
    expected: { shown: 'Brand', saveDisabled: true },
  });
});

test('a list read sent before a rename was saved', async () => {
  const { field, save } = open();
  const answers: Array<(name: string) => void> = [];
  fake.fetchWithAuth.mockImplementation(() => new Promise((resolve) => {
    answers.push((name) => resolve({ ok: true, json: async () => [{ ...drive, name }] }));
  }));
  fake.patch.mockResolvedValueOnce({});
  act(() => void useDriveStore.getState().refreshDrives());
  act(() => typeInto(field, 'Brand'));
  await act(async () => click(save));
  await act(async () => answers[1]?.('Brand'));
  await act(async () => answers[0]?.('Design'));
  assert({
    given: 'its answer, with the old name, after the rename',
    should: 'show the new name',
    actual: { reads: answers.length, shown: field.value },
    expected: { reads: 2, shown: 'Brand' },
  });
});

test.each([['can publish', {}, true], ['cannot publish', { canPublish: false }, false], ['is a Home drive', { kind: 'HOME' as const }, false]])(
  'the site front page setting, in a drive that %s',
  (_name, of, isShown) => {
    useDriveStore.setState({ drives: [{ ...drive, ...of }], lastFetched: Date.now() });
    const root = mount(<GeneralSettingsPage />);
    assert({
      given: 'the General settings',
      should: isShown ? 'offer it' : 'leave it out',
      actual: root.textContent?.includes('Site front page'),
      expected: isShown,
    });
  },
);
