// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RoleEditor } from './RoleEditor';
import { patch } from '@/lib/auth/auth-fetch';

const NONE = { canView: false, canEdit: false, canShare: false };
const VIEW = { ...NONE, canView: true };

vi.mock('@/hooks/useOrgLapsed', () => ({ useOrgLapsed: () => false, LAPSED_LOOSEN_NOTE: '' }));
vi.mock('@/hooks/useDrive', () => ({ useDriveStore: () => null }));
vi.mock('@/lib/auth/auth-fetch', () => ({ post: vi.fn(), patch: vi.fn().mockResolvedValue({}) }));
vi.mock('@/imago/retained/components/members/PermissionsGrid', () => ({
  PermissionsGrid: ({ onChange }: { onChange: (pageId: string, perms: typeof NONE) => void }) => (
    <>
      <button onClick={() => onChange('unchecked', { ...NONE })}>Uncheck</button>
      {['hidden', 'unlisted'].map((id) => <button key={id} onClick={() => { onChange(id, { ...VIEW }); onChange(id, { ...NONE }); }}>Check and uncheck {id}</button>)}
    </>
  ),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it.each([
  ['without permissions for the drive', null, { hidden: NONE, shown: VIEW, unchecked: NONE }],
  ['with permissions for the drive', VIEW, { hidden: NONE, shown: VIEW, unchecked: NONE, unlisted: NONE }],
])('should save a role %s with every page it listed, and leave entries without permissions to the server', async (_what, driveWidePermissions, saved) => {
  const permissions = { hidden: NONE, shown: VIEW, unchecked: VIEW, older: false as unknown as typeof NONE };
  render(<RoleEditor driveId="d" role={{ id: 'r', name: 'Reader', isDefault: false, position: 0, permissions, driveWidePermissions }} onSave={vi.fn()} onCancel={vi.fn()} />);
  for (const name of ['Uncheck', 'Check and uncheck hidden', 'Check and uncheck unlisted']) fireEvent.click(screen.getByRole('button', { name }));
  fireEvent.click(screen.getByRole('button', { name: 'Save role' }));
  await waitFor(() => expect(patch).toHaveBeenCalledWith('/api/drives/d/roles/r', expect.objectContaining({ permissions: saved })));
});

it('should also save the pages a role hides when the same role was loaded again while it was open', async () => {
  const editor = () => <RoleEditor driveId="d" role={{ id: 'r', name: 'Reader', isDefault: false, position: 0, permissions: { hidden: { ...NONE } }, driveWidePermissions: null }} onSave={vi.fn()} onCancel={vi.fn()} />;
  render(editor()).rerender(editor());
  fireEvent.click(screen.getByRole('button', { name: 'Save role' }));
  await waitFor(() => expect(patch).toHaveBeenCalledWith('/api/drives/d/roles/r', expect.objectContaining({ permissions: { hidden: NONE } })));
});

it('should also save a page the role listed when it was opened when the role no longer lists it by now', async () => {
  const editor = (permissions: Record<string, typeof NONE>) => <RoleEditor driveId="d" role={{ id: 'r', name: 'Reader', isDefault: false, position: 0, permissions, driveWidePermissions: null }} onSave={vi.fn()} onCancel={vi.fn()} />;
  render(editor({ hidden: NONE })).rerender(editor({}));
  fireEvent.click(screen.getByRole('button', { name: 'Save role' }));
  await waitFor(() => expect(patch).toHaveBeenCalledWith('/api/drives/d/roles/r', expect.objectContaining({ permissions: { hidden: NONE } })));
});
