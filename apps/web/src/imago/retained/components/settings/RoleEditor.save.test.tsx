// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RoleEditor } from './RoleEditor';
import { patch, post } from '@/lib/auth/auth-fetch';

const NONE = { canView: false, canEdit: false, canShare: false };
const VIEW = { ...NONE, canView: true };

vi.mock('@/hooks/useOrgLapsed', () => ({ useOrgLapsed: () => false, LAPSED_LOOSEN_NOTE: '' }));
vi.mock('@/hooks/useDrive', () => ({ useDriveStore: () => null }));
vi.mock('@/lib/auth/auth-fetch', () => ({ post: vi.fn().mockResolvedValue({}), patch: vi.fn().mockResolvedValue({}) }));
vi.mock('@/imago/retained/components/members/PermissionsGrid', () => ({
  PermissionsGrid: ({ onChange, onUnlist, onClear }: { onClear: (pageId: string) => void; onChange: (pageId: string, perms: typeof NONE) => void; onUnlist: (pageId: string) => void }) => (
    <>
      <button onClick={() => onChange('unchecked', { ...NONE })}>Uncheck</button>
      <button onClick={() => ['hidden', 'shown', 'older', 'unlisted'].forEach(onClear)}>Clear</button>
      {['hidden', 'older', 'unlisted'].map((id) => <button key={id} onClick={() => onUnlist(id)}>Unlist {id}</button>)}
      {['hidden', 'unlisted'].map((id) => <button key={id} onClick={() => { onChange(id, { ...VIEW }); onChange(id, { ...NONE }); }}>Check and uncheck {id}</button>)}
    </>
  ),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it.each([
  ['without permissions for the drive', null, { hidden: NONE, shown: VIEW, unchecked: NONE, unlisted: NONE }],
  ['with permissions for the drive', VIEW, { hidden: NONE, shown: VIEW, unchecked: NONE, unlisted: NONE }],
])('should save a role %s with every page it listed or that was ticked, and leave entries without permissions to the server', async (_what, driveWidePermissions, saved) => {
  const permissions = { hidden: NONE, shown: VIEW, unchecked: VIEW, older: false as unknown as typeof NONE };
  render(<RoleEditor driveId="d" role={{ id: 'r', name: 'Reader', isDefault: false, position: 0, permissions, driveWidePermissions }} onSave={vi.fn()} onCancel={vi.fn()} />);
  for (const name of ['Uncheck', 'Check and uncheck hidden', 'Check and uncheck unlisted']) fireEvent.click(screen.getByRole('button', { name }));
  fireEvent.click(screen.getByRole('button', { name: 'Save role' }));
  await waitFor(() => expect(patch).toHaveBeenCalledWith('/api/drives/d/roles/r', expect.objectContaining({ permissionsPatch: saved })));
});

it('should also save the pages a role hides when the same role was loaded again while it was open', async () => {
  const editor = () => <RoleEditor driveId="d" role={{ id: 'r', name: 'Reader', isDefault: false, position: 0, permissions: { hidden: { ...NONE } }, driveWidePermissions: null }} onSave={vi.fn()} onCancel={vi.fn()} />;
  render(editor()).rerender(editor());
  fireEvent.click(screen.getByRole('button', { name: 'Save role' }));
  await waitFor(() => expect(patch).toHaveBeenCalledWith('/api/drives/d/roles/r', expect.objectContaining({ permissionsPatch: { hidden: NONE } })));
});

it('should also save a page the role listed when it was opened when the role no longer lists it by now', async () => {
  const editor = (permissions: Record<string, typeof NONE>) => <RoleEditor driveId="d" role={{ id: 'r', name: 'Reader', isDefault: false, position: 0, permissions, driveWidePermissions: null }} onSave={vi.fn()} onCancel={vi.fn()} />;
  render(editor({ hidden: NONE })).rerender(editor({}));
  fireEvent.click(screen.getByRole('button', { name: 'Save role' }));
  await waitFor(() => expect(patch).toHaveBeenCalledWith('/api/drives/d/roles/r', expect.objectContaining({ permissionsPatch: { hidden: NONE } })));
});

const press = (...names: string[]) => names.forEach((name) => fireEvent.click(screen.getByRole('button', { name })));
const OLDER = false as unknown as typeof NONE;

it.each([
  ['a page it listed', ['Unlist hidden'], { hidden: null, shown: VIEW }],
  ['a page whose entry has no permissions', ['Unlist older'], { hidden: NONE, shown: VIEW, older: null }],
  ['a page that was only ticked since', ['Check and uncheck unlisted', 'Unlist unlisted'], { hidden: NONE, shown: VIEW }],
  ['a page that was only ticked since, with Clear', ['Check and uncheck unlisted', 'Clear'], { hidden: NONE, shown: NONE, older: NONE }],
  ['a page that is cleared afterwards', ['Unlist hidden', 'Clear'], { hidden: null, shown: NONE, older: NONE }],
])('should take %s out of the role', async (_what, presses, saved) => {
  render(<RoleEditor driveId="d" role={{ id: 'r', name: 'Reader', isDefault: false, position: 0, permissions: { hidden: NONE, shown: VIEW, older: OLDER }, driveWidePermissions: null }} onSave={vi.fn()} onCancel={vi.fn()} />);
  press(...presses, 'Save role');
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
  const body = vi.mocked(patch).mock.calls[0]?.[1] as Record<string, unknown>;
  expect(body.permissionsPatch).toEqual(saved);
  expect(body).not.toHaveProperty('permissions');
});

it('should save a new role with the pages that were ticked, also when they were unticked again, and no others', async () => {
  render(<RoleEditor driveId="d" onSave={vi.fn()} onCancel={vi.fn()} />);
  fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Reader' } });
  press('Check and uncheck hidden', 'Clear', 'Check and uncheck unlisted', 'Save role');
  await waitFor(() => expect(post).toHaveBeenCalledWith('/api/drives/d/roles', expect.objectContaining({ permissions: { unlisted: NONE } })));
});
