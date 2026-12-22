// @vitest-environment jsdom
import { act } from 'react';
import { beforeEach, afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { ImagoSWRProvider } from '@/imago/api/swr-provider';
import { click, mount, unmountAll } from '../../test-support/dom';
import { fakeWeb } from '../../test-support/fake-web';

type FakeDrive = { id: string; isOwned: boolean; role: string };
const drives = vi.hoisted(() => ({ answer: vi.fn() }));
vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({ fetchWithAuth: drives.answer }));
vi.mock('@/imago/retained/components/settings/EnvironmentsManager', () => ({
  EnvironmentsManager: ({ driveId, canAdminister }: { driveId: string; canAdminister: boolean }) => (
    <p>{`environments of ${driveId}, administer ${canAdminister}`}</p>
  ),
}));

import { useDriveStore } from '@/imago/retained/hooks/useDrive';
import { DriveEnvironments } from './drive-environments';

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

const show = async (list: FakeDrive[] | 'fails', localEnvs = true): Promise<HTMLElement> => {
  drives.answer.mockImplementation(async () =>
    list === 'fails' ? new Response(null, { status: 500 }) : Response.json(list));
  const web = fakeWeb({
    'GET /api/env-bridge/machines': () => (localEnvs ? Response.json({ machines: [] }) : new Response(null, { status: 404 })),
  });
  const root = mount(
    <ImagoSWRProvider client={web.client}>
      <DriveEnvironments driveId="d1" />
    </ImagoSWRProvider>,
  ) as HTMLElement;
  await settle();
  return root;
};

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  useDriveStore.setState({ drives: [], isLoading: false, lastFetched: 0 });
});
afterEach(() => {
  unmountAll();
  vi.restoreAllMocks();
});

const owner = { id: 'd1', isOwned: true, role: 'OWNER' };

describe('DriveEnvironments', () => {
  test.each([
    ['the owner', owner, true, 'Connect this computerenvironments of d1, administer true'],
    ['an admin', { id: 'd1', isOwned: false, role: 'ADMIN' }, true, 'Connect this computerenvironments of d1, administer true'],
    ['a member', { id: 'd1', isOwned: false, role: 'MEMBER' }, true, 'environments of d1, administer false'],
    ['the owner, where local environments are off', owner, false, 'environments of d1, administer true'],
  ])('%s', async (given, drive, localEnvs, expected) => {
    const root = await show([drive], localEnvs);
    assert({ given, should: 'offer to connect a computer only where it can work', actual: root.textContent, expected });
  });

  test('a drive that is not there', async () => {
    const root = await show([]);
    assert({
      given: 'a drive list without this drive',
      should: 'say it was not found',
      actual: root.textContent?.includes('Drive not found'),
      expected: true,
    });
  });

  test('a drive list that cannot be read', async () => {
    const root = await show('fails');
    const failed = root.textContent?.includes('Could not load this drive');
    drives.answer.mockImplementation(async () => Response.json([owner]));
    click(root.querySelector('button') as HTMLButtonElement);
    await settle();
    assert({
      given: 'a failed read, then Try again',
      should: 'show the error instead of loading forever, then the environments',
      actual: [failed, root.textContent?.includes('environments of d1')],
      expected: [true, true],
    });
  });
});
