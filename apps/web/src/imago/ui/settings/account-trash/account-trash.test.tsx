// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import type { Drive } from '@pagespace/lib/types';
import { click, mount, typeInto, unmountAll } from '@/imago/ui/test-support/dom';
import { useDriveStore } from '@/hooks/useDrive';
import { AccountTrash, AccountTrashView, type AccountTrashViewProps } from './account-trash';

const fake = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), post: vi.fn(), del: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => fake);

afterEach(unmountAll);

const drive = (overrides: Partial<Drive> & Pick<Drive, 'id' | 'name'>): Drive => ({
  slug: overrides.id,
  ownerId: 'me',
  isTrashed: true,
  trashedAt: '2026-10-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  isOwned: true,
  role: 'OWNER',
  lastAccessedAt: null,
  ...overrides,
});

const old = drive({ id: 'a', name: 'Old Client Work' });

const view = (overrides: Partial<AccountTrashViewProps> = {}) => {
  const mocks = {
    onRestore: vi.fn(),
    onAskDelete: vi.fn(),
    onTyped: vi.fn(),
    onCancelDelete: vi.fn(),
    onDelete: vi.fn(),
  };
  const base = { drives: [old], confirmingId: null, typed: '' };
  return { props: mocks, container: mount(<AccountTrashView {...base} {...mocks} {...overrides} />) };
};

const button = (container: HTMLElement, name: string): HTMLButtonElement => {
  const found = [...container.querySelectorAll('button')].find((item) => item.textContent === name || item.getAttribute('aria-label') === name);
  if (found === undefined) throw new Error(`${name} is missing`);
  return found;
};

describe('AccountTrashView', () => {
  test('lists each trashed drive with its name, its trashed date, and Restore and Delete permanently', () => {
    const { container } = view();
    assert({
      given: 'one trashed drive',
      should: 'show the name, Trashed with a date, Restore and the icon Delete permanently button, and no page count or countdown',
      actual: {
        h1: container.querySelector('h1')?.textContent,
        name: container.querySelector('.truncate')?.textContent,
        when: container.textContent?.includes('Trashed '),
        restore: button(container, 'Restore').textContent,
        remove: button(container, 'Delete permanently').getAttribute('aria-label'),
        pages: /\d+ pages/.test(container.textContent ?? ''),
        countdown: container.textContent?.includes('Deletes in'),
      },
      expected: {
        h1: 'Trashed drives',
        name: 'Old Client Work',
        when: true,
        restore: 'Restore',
        remove: 'Delete permanently',
        pages: false,
        countdown: false,
      },
    });
  });

  test('Restore reports the drive it was pressed on', () => {
    const { container, props } = view();
    click(button(container, 'Restore'));
    assert({
      given: 'a press on Restore',
      should: 'report that drive',
      actual: props.onRestore.mock.calls.map((call) => call[0].id),
      expected: ['a'],
    });
  });

  test('the confirm form is absent until Delete permanently is pressed', () => {
    const { container } = view();
    assert({
      given: 'no confirmation open',
      should: 'show no confirm form',
      actual: container.querySelector('form[aria-label="Confirm permanent delete"]'),
      expected: null,
    });
  });

  test('with the confirm form open, Delete permanently stays disabled until the typed name matches', () => {
    const { container } = view({ confirmingId: 'a', typed: 'Old Client' });
    const submit = container.querySelector<HTMLButtonElement>('form button[type="submit"]');
    if (submit === null) throw new Error('confirm button is missing');
    assert({
      given: 'a partial name typed into the confirm form',
      should: 'keep the confirm button disabled',
      actual: { disabled: submit.disabled, form: container.querySelector('form')?.getAttribute('aria-label') },
      expected: { disabled: true, form: 'Confirm permanent delete' },
    });
  });

  test('a matching name enables the confirm button, and pressing it reports the drive', () => {
    const { container, props } = view({ confirmingId: 'a', typed: 'old client work' });
    const submit = container.querySelector<HTMLButtonElement>('form button[type="submit"]');
    if (submit === null) throw new Error('confirm button is missing');
    click(submit);
    assert({
      given: 'the typed name matching the drive’s name',
      should: 'enable the confirm button and report the drive when pressed',
      actual: { disabled: submit.disabled, deleted: props.onDelete.mock.calls.map((call) => call[0].id) },
      expected: { disabled: false, deleted: ['a'] },
    });
  });

  test('typing into the confirm field reports the text', () => {
    const { container, props } = view({ confirmingId: 'a', typed: '' });
    const input = container.querySelector('input');
    if (input === null) throw new Error('confirm input is missing');
    typeInto(input, 'Old');
    assert({
      given: 'text typed into the confirm field',
      should: 'report the new value',
      actual: props.onTyped.mock.calls,
      expected: [['Old']],
    });
  });

  test('Cancel closes the confirmation', () => {
    const { container, props } = view({ confirmingId: 'a' });
    click(button(container, 'Cancel'));
    assert({
      given: 'a press on Cancel',
      should: 'ask for the confirmation to close',
      actual: props.onCancelDelete.mock.calls.length,
      expected: 1,
    });
  });

  test('with no trashed drives it says so and lists nothing', () => {
    const { container } = view({ drives: [] });
    assert({
      given: 'an empty trash',
      should: 'show the empty line and no group',
      actual: { text: container.textContent?.includes('No trashed drives.'), group: container.querySelector('[role="group"]') },
      expected: { text: true, group: null },
    });
  });
});

describe('AccountTrash', () => {
  const live = drive({ id: 'b', name: 'Design', isTrashed: false, trashedAt: null });
  const answers = () =>
    fake.fetchWithAuth.mockImplementation(async (url: string) => Response.json(url.includes('includeTrash') ? [live, old] : [live]));
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 5)));
  const ids = () => useDriveStore.getState().drives.map((item) => item.id);
  afterEach(() => {
    unmountAll();
    useDriveStore.getState().reset();
    fake.fetchWithAuth.mockReset();
  });

  test('another read of the drive list while the trash is open, as after a reload', async () => {
    answers();
    const container = mount(<AccountTrash viewerId="me" />);
    await act(() => useDriveStore.getState().fetchDrives(false, true));
    await settle();
    assert({
      given: 'a forced read that did not ask for trashed drives',
      should: 'still list the trashed drive',
      actual: container.textContent?.includes('Old Client Work'),
      expected: true,
    });
  });

  const EMPTY = 'No trashed drives.';

  test('the trash before its list has been read', async () => {
    let answer: (response: Response) => void = () => {};
    fake.fetchWithAuth.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    const container = mount(<AccountTrash viewerId="me" />);
    const reading = container.textContent ?? '';
    answer(Response.json([live]));
    await settle();
    assert({
      given: 'a slow read that finds nothing trashed',
      should: 'say it is loading, and only then that there is nothing',
      actual: { loading: reading.includes('Loading trashed drives'), empty: reading.includes(EMPTY), after: container.textContent?.includes(EMPTY) },
      expected: { loading: true, empty: false, after: true },
    });
  });

  test('a list that could not be read', async () => {
    fake.fetchWithAuth.mockRejectedValueOnce(new Error('offline'));
    const container = mount(<AccountTrash viewerId="me" />);
    await settle();
    const failed = { alert: container.querySelector('[role="alert"]')?.textContent, empty: container.textContent?.includes(EMPTY) };
    answers();
    act(() => button(container, 'Try again').click());
    await settle();
    assert({
      given: 'a failed read, then Try again',
      should: 'say it failed instead of that nothing is there, then list the drive',
      actual: { ...failed, listed: container.textContent?.includes('Old Client Work') },
      expected: { alert: 'Trashed drives could not be loaded.', empty: false, listed: true },
    });
  });

  test('leaving the trash', async () => {
    answers();
    mount(<AccountTrash viewerId="me" />);
    await settle();
    const open = ids();
    unmountAll();
    const left = ids();
    await useDriveStore.getState().fetchDrives(false, true);
    assert({
      given: 'the screen closed after it listed a trashed drive',
      should: 'drop trashed drives from the shared list at once, and not ask for them again',
      actual: { open, left, asked: fake.fetchWithAuth.mock.lastCall },
      expected: { open: ['b', 'a'], left: ['b'], asked: ['/api/drives'] },
    });
  });

  test('leaving the trash before it has loaded', async () => {
    answers();
    mount(<AccountTrash viewerId="me" />);
    unmountAll();
    await settle();
    assert({
      given: 'an answer with trashed drives after the screen closed',
      should: 'keep only the others',
      actual: ids(),
      expected: ['b'],
    });
  });

  test('a restore that finishes after the trash was left', async () => {
    answers();
    let restored: () => void = () => {};
    fake.post.mockReturnValueOnce(new Promise<void>((resolve) => { restored = resolve; }));
    const container = mount(<AccountTrash viewerId="me" />);
    await settle();
    act(() => button(container, 'Restore').click());
    unmountAll();
    restored();
    await settle();
    assert({
      given: 'the list read again once the drive is restored',
      should: 'leave trashed drives out of it, and of the reads after it',
      actual: { withTrash: useDriveStore.getState().withTrash, ids: ids() },
      expected: { withTrash: false, ids: ['b'] },
    });
  });
});
