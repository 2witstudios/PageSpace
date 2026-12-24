// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, typeInto, unmountAll } from '@/imago/ui/test-support/dom';
import { useDriveStore, type Drive } from '@/hooks/useDrive';
import { useLiveDrives } from '@/imago/ui/frame/drives/use-live-drives';

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (payload: unknown) => void>(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth: fake.fetchWithAuth, patch: vi.fn() }));
vi.mock('@/imago/retained-adapters/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/imago/retained-adapters/navigation')>()),
  useParams: () => ({ driveId: 'd1' }),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/imago/retained/stores/useSocketStore', () => {
  const socket = {
    on: (event: string, handler: (payload: unknown) => void) => fake.handlers.set(event, handler),
    off: (event: string) => fake.handlers.delete(event),
  };
  return { useSocketStore: (select: (state: { socket: typeof socket }) => unknown) => select({ socket }) };
});

const { default: ContextSettingsPage } = await import('./page');

const drive: Drive = {
  id: 'd1', name: 'Design', slug: 'design', ownerId: 'u1', isOwned: true, isTrashed: false, trashedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};

beforeEach(() => {
  vi.useFakeTimers();
  useDriveStore.setState({ drives: [drive], lastFetched: Date.now(), isLoading: false, withTrash: false });
  fake.fetchWithAuth.mockImplementation((url: string) =>
    Promise.resolve(Response.json(url === '/api/drives' ? [{ ...drive, name: 'Renamed' }] : { id: 'd1', drivePrompt: 'saved' })));
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  useDriveStore.getState().reset();
});

function Shell() {
  useLiveDrives();
  return <ContextSettingsPage />;
}

test('text typed into Drive context, when the drive changes elsewhere', async () => {
  const root = mount(<Shell />);
  await act(() => vi.advanceTimersByTimeAsync(50));
  const field = root.querySelector('textarea');
  if (field === null) throw new Error('the context field is missing');
  act(() => typeInto(field, 'saved, and more typed since'));
  await act(async () => {
    fake.handlers.get('drive:updated')?.({ driveId: 'd1', operation: 'updated' });
    await vi.advanceTimersByTimeAsync(1000);
  });
  assert({
    given: 'unsaved text in the field and a drive:updated event that refreshes the drive list',
    should: 'show the new name around the same field, with the text still in it',
    actual: {
      renamed: root.textContent?.includes('Renamed'),
      sameField: root.querySelector('textarea') === field,
      text: root.querySelector('textarea')?.value,
    },
    expected: { renamed: true, sameField: true, text: 'saved, and more typed since' },
  });
});
