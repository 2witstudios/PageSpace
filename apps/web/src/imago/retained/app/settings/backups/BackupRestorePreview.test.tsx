// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { click, mount, unmountAll } from '@/imago/ui/test-support/dom';
import type { RestoreDiff } from '@/imago/retained-adapters/ui-contracts';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { BackupRestorePreview, PreviewCounts } from './BackupRestorePreview';
import type { SerializedBackup } from './utils';

vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth: vi.fn() }));

afterEach(unmountAll);

const diff: RestoreDiff = {
  toCreate: [{ pageId: 'a', title: 'A', type: 'DOCUMENT' }],
  toOverwrite: [{ pageId: 'b', title: 'B', type: 'DOCUMENT', currentHash: null, backupHash: null }, { pageId: 'c', title: 'C', type: 'DOCUMENT', currentHash: null, backupHash: null }],
  toOrphan: [{ pageId: 'd', title: 'D' }],
  unchanged: [{ pageId: 'e' }, { pageId: 'f' }, { pageId: 'g' }],
};

describe('BackupRestorePreview counts', () => {
  test('shows restored, soft-deleted and unchanged page counts from the diff', () => {
    const container = mount(<PreviewCounts diff={diff} />);
    assert({
      given: 'a diff with 3 pages to restore, 1 to soft-delete and 3 unchanged',
      should: 'list the three counts in the board wording',
      actual: [...container.querySelectorAll('li')].map((node) => node.textContent),
      expected: [
        '3 pages will be restored from the snapshot',
        '1 pages added since the backup will be soft-deleted',
        '3 pages unchanged',
      ],
    });
  });
});

describe('BackupRestorePreview roles', () => {
  const restoreWith = async (id: string, removedRoles: object[], openToOrg = false) => {
    vi.mocked(fetchWithAuth).mockResolvedValue({ ok: true, json: async () => ({ diff, removedRoles, openToOrg }) } as unknown as Response);
    const onRestore = vi.fn();
    const container = mount(<BackupRestorePreview driveId="d1" backup={{ id } as SerializedBackup} restoring={false} onRestore={onRestore} onCancel={() => {}} />);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const button = container.querySelector('button')!;
    click(button);
    return { button: button.textContent, text: container.textContent ?? '', calls: onRestore.mock.calls };
  };

  test('names the roles in use that go, and who holds them, before the restore is confirmed', async () => {
    const { button, text, calls } = await restoreWith('b1', [{ name: 'Readers', holders: { people: 2, agents: 1 } }]);
    assert({
      given: 'a role in use that is not in the backup',
      should: 'show it with its holders and pass on that this was confirmed',
      actual: { button, named: text.includes('Readers: 2 people and 1 agent'), calls },
      expected: { button: 'Restore and remove these roles', named: true, calls: [['b1', true]] },
    });
  });

  test('says what people have in an open organization drive after the restore', async () => {
    const roles = [{ name: 'Readers', holders: { people: 1 } }];
    const said = async (id: string, open: boolean) => (await restoreWith(id, roles, open)).text.includes('In this Open drive they then have the access everyone in the organization has.');
    assert({
      given: 'a role that goes, in an open organization drive and in another drive',
      should: 'say it only for the open one',
      actual: [await said('b3', true), await said('b4', false)],
      expected: [true, false],
    });
  });

  test('says nothing about roles when none in use goes', async () => {
    const { button, text, calls } = await restoreWith('b2', []);
    assert({
      given: 'a backup with every role in use',
      should: 'restore without a word on roles',
      actual: { button, mentioned: text.includes('role'), calls },
      expected: { button: 'Restore now', mentioned: false, calls: [['b2', false]] },
    });
  });
});
