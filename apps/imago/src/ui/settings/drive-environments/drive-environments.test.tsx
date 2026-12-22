// @vitest-environment jsdom
import { beforeEach, afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { mount, unmountAll } from '../../test-support/dom';

type FakeDrive = { id: string; isOwned: boolean; role: string };
const store = vi.hoisted(() => ({
  state: { drives: [] as unknown[], isLoading: false, lastFetched: 1, fetchDrives: async () => {} },
}));
vi.mock('@/retained/hooks/useDrive', () => ({
  useDriveStore: (select: (state: typeof store.state) => unknown) => select(store.state),
}));
vi.mock('@/retained/components/settings/EnvironmentsManager', () => ({
  EnvironmentsManager: ({ driveId, canAdminister }: { driveId: string; canAdminister: boolean }) => (
    <p>{`environments of ${driveId}, administer ${canAdminister}`}</p>
  ),
}));

import { DriveEnvironments } from './drive-environments';

const show = (drives: FakeDrive[], more: Partial<typeof store.state> = {}): string => {
  store.state = { ...store.state, drives, ...more };
  return mount(<DriveEnvironments driveId="d1" />).textContent ?? '';
};

beforeEach(() => {
  store.state = { drives: [], isLoading: false, lastFetched: 1, fetchDrives: async () => {} };
});
afterEach(unmountAll);

describe('DriveEnvironments', () => {
  test('who may administer', () => {
    assert({
      given: 'the owner, an admin, then a member',
      should: 'offer to connect this computer and administer the list only to the first two',
      actual: [
        show([{ id: 'd1', isOwned: true, role: 'OWNER' }]),
        show([{ id: 'd1', isOwned: false, role: 'ADMIN' }]),
        show([{ id: 'd1', isOwned: false, role: 'MEMBER' }]),
      ],
      expected: [
        'Connect this computerenvironments of d1, administer true',
        'Connect this computerenvironments of d1, administer true',
        'environments of d1, administer false',
      ],
    });
  });

  test('a drive that is not there', () => {
    const missing = show([]);
    const loading = show([], { lastFetched: 0 });
    assert({
      given: 'the drive list read without this drive, then not read yet',
      should: 'say it was not found only once the list is known',
      actual: [missing.includes('Drive not found'), loading.includes('Drive not found')],
      expected: [true, false],
    });
  });
});
