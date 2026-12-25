// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { RoleEditor } from './RoleEditor';

const NONE = { canView: false, canEdit: false, canShare: false };
const VIEW = { ...NONE, canView: true };
const pages = ['Closed', 'Open', 'Unlisted', 'Secluded'].map((title) => ({ id: title, title, type: 'DOCUMENT', isPrivate: title === 'Secluded', children: [] }));

vi.mock('@/hooks/useOrgLapsed', () => ({ useOrgLapsed: () => false, LAPSED_LOOSEN_NOTE: '' }));
vi.mock('@/hooks/useDrive', () => ({ useDriveStore: () => null }));
vi.mock('@/lib/auth/auth-fetch', () => ({ post: vi.fn(), patch: vi.fn(), fetchWithAuth: vi.fn(async () => Response.json({ pages })) }));
vi.mock('@/imago/retained/components/common/PageTypeIcon', () => ({ PageTypeIcon: () => null }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
afterEach(cleanup);

const show = async (driveWidePermissions: typeof VIEW | null) => {
  render(<RoleEditor driveId="d" role={{ id: 'r', name: 'Reader', isDefault: false, position: 0, permissions: { Closed: NONE, Open: VIEW }, driveWidePermissions }} onSave={vi.fn()} onCancel={vi.fn()} />);
  await screen.findByRole('checkbox', { name: 'View Unlisted' });
};
const toggle = (title: string) => fireEvent.click(screen.getByRole('checkbox', { name: `View ${title}` }));
const noted = (note: string) => pages.map(({ title }) => title).filter((title) =>
  within(screen.getByRole('checkbox', { name: `View ${title}` }).closest('[role=row]') as HTMLElement).queryByText(note) !== null);

it('should say of a page the role does not list that it is as for every member, so that unticked means closed', async () => {
  await show(null);
  expect(noted('As every member')).toEqual(['Unlisted']);
  toggle('Open');
  expect(noted('As every member')).toEqual(['Unlisted']);
  toggle('Unlisted');
  expect(noted('As every member')).toEqual([]);
  // Unticked again it is not saved, so it is as before
  toggle('Unlisted');
  expect(noted('As every member')).toEqual(['Unlisted']);
});

it('should say that it is as in the whole drive when the role has permissions for that, until it is unticked', async () => {
  await show(VIEW);
  expect(noted('As in the whole drive')).toEqual(['Unlisted']);
  toggle('Unlisted');
  toggle('Unlisted');
  expect(noted('As in the whole drive')).toEqual([]);
});

it.each([['with', VIEW], ['without', null]])('should call a private page the role does not list private, %s permissions for the whole drive', async (_with, driveWidePermissions) => {
  await show(driveWidePermissions);
  expect(noted('Private')).toEqual(['Secluded']);
  toggle('Secluded');
  expect(noted('Private')).toEqual([]);
});
