// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { click, mount, typeInto, unmountAll } from '@/imago/ui/test-support/dom';
import { useDriveStore, type Drive } from '@/hooks/useDrive';

const fake = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), patch: vi.fn(), del: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => fake);
vi.mock('@/imago/retained-adapters/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/imago/retained-adapters/navigation')>()),
  useParams: () => ({ driveId: 'd1' }),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/imago/retained/hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 'u1', role: 'user' } }) }));
vi.mock('@/imago/retained/components/common/PagePickerPopover', () => ({ PagePickerPopover: () => null }));
vi.mock('swr', () => ({
  useSWRConfig: () => ({ mutate: vi.fn() }),
  default: () => ({ data: undefined, mutate: vi.fn() }),
}));

const { default: DomainsSettingsPage } = await import('./page');

const drive: Drive = {
  id: 'd1', name: 'Design', slug: 'design', ownerId: 'u1', isOwned: true, isTrashed: false, trashedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};
const FIELDS = ['Default share image', 'Favicon'] as const;

afterEach(() => {
  unmountAll();
  useDriveStore.getState().reset();
  fake.patch.mockReset();
});

test.each(FIELDS)('the %s address while it saves', async (title) => {
  useDriveStore.setState({ drives: [drive], lastFetched: Date.now() });
  const root = mount(<DomainsSettingsPage />);
  const field = root.querySelectorAll<HTMLInputElement>('input[type="url"]')[FIELDS.indexOf(title)];
  if (field === undefined) throw new Error(`the ${title} field is missing`);
  let saved = () => {};
  fake.patch.mockReturnValueOnce(new Promise<void>((resolve) => { saved = resolve; }));
  act(() => typeInto(field, 'https://images.example/a.png'));
  const save = [...root.querySelectorAll('button')].filter((button) => button.textContent === 'Save' && !button.disabled);
  act(() => click(save[0]!));
  const saving = field.disabled;
  await act(async () => saved());
  assert({
    given: 'a save under way, then done',
    should: 'take no typing that the save would throw away, then open again with the saved address',
    actual: { saves: save.length, saving, after: field.disabled, shown: field.value },
    expected: { saves: 1, saving: true, after: false, shown: 'https://images.example/a.png' },
  });
});
