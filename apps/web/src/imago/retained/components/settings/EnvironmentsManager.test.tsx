// @vitest-environment jsdom
import '@/imago/retained/test/setup';
/**
 * Drive settings → Environments (GA wave 3, leaf 4; LEN-7, LEN-11, LEN-13).
 * The list-and-detail shape: a local row shows its status and its ACCESS
 * LEVEL on one line with ONE control to change it, and opens the editor; the
 * OWNER gets Stop / Resume and the activity panel; a drive admin who did not
 * enrol the machine gets the same page read-only with a line naming the
 * owner, and keeps Revoke. Widening to Full access is one confirmed step, and
 * per-assistant exceptions are managed from the row. The effective capability
 * is `intersectCapabilities` over what the machine advertised and the level.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const mockUseDriveEnvs = vi.fn();
vi.mock('@/imago/retained/hooks/drive-envs/useDriveEnvs', () => ({ useDriveEnvs: (...args: unknown[]) => mockUseDriveEnvs(...args) }));
const mockUseAuth = vi.fn();
vi.mock('@/imago/retained/hooks/useAuth', () => ({ useAuth: () => mockUseAuth() }));
vi.mock('@/imago/retained/hooks/useSocket', () => ({ useSocket: () => null }));
const mockPatch = vi.fn();
const mockDel = vi.fn();
const mockFetchWithAuth = vi.fn();
vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({ patch: (...args: unknown[]) => mockPatch(...args), del: (...args: unknown[]) => mockDel(...args), fetchWithAuth: (...args: unknown[]) => mockFetchWithAuth(...args) }));
const mockPanel = vi.fn();
vi.mock('@/imago/retained/components/agents/EnvActivityPanel', () => ({ EnvActivityPanel: (props: Record<string, unknown>) => { mockPanel(props); return <div data-testid="activity-panel" />; } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
const mockStartEditing = vi.fn();
const mockEndEditing = vi.fn();
vi.mock('@/imago/retained/stores/useEditingStore', () => ({ useEditingStore: { getState: () => ({ startEditing: mockStartEditing, endEditing: mockEndEditing }) } }));

import { EnvironmentsManager } from './EnvironmentsManager';
import { ownerDisplayName } from './EnvironmentEditor';
import type { DriveEnvDTO } from '@pagespace/lib/drive-envs/env-contract';

const OWNER = 'user-owner';
const ADMIN = 'user-admin';
const mac: Extract<DriveEnvDTO, { substrate: 'local' }> = { id: 'env-mac', driveId: 'drive-1', name: 'mac', substrate: 'local', status: 'connected', label: 'jono-macstudio', enrolled: true, serverPolicy: { ops: ['fs_read'], checkpoint: false }, ownerId: OWNER, capabilities: { shell: true, pty: false, fs: true, checkpoint: false }, accessLevel: 'ask_me', effectiveAccessLevel: null, agentExceptions: [], paused: false, visibleToGlobalAssistant: false, isHome: false, createdAt: '2026-09-01T00:00:00.000Z' };
const cloud: DriveEnvDTO = { id: 'env-cloud', driveId: 'drive-1', name: 'staging', substrate: 'sprite', status: 'running', visibleToGlobalAssistant: false, isHome: false, createdAt: '2026-09-01T00:00:00.000Z' };
const mutate = vi.fn();

function feed(envs: DriveEnvDTO[]) {
  mockUseDriveEnvs.mockReturnValue({ envs, isLoading: false, error: undefined, mutate });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPatch.mockResolvedValue({});
  mockDel.mockResolvedValue({});
  mockFetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ members: [{ userId: OWNER, user: { name: 'Jono', email: 'jono@example.test' } }] }) });
  feed([cloud, mac]);
});

const asOwner = () => mockUseAuth.mockReturnValue({ user: { id: OWNER } });
const asAdmin = () => mockUseAuth.mockReturnValue({ user: { id: ADMIN } });

describe('the list', () => {
  it('LEN-11: lists every environment; a local row shows whose machine it is and its status and level on ONE line ("Connected · Ask me"), with a single control for the level; only a local row opens an editor', async () => {
    asOwner();
    render(<EnvironmentsManager driveId="drive-1" canAdminister />);
    const cloudRow = screen.getByTestId('env-row-env-cloud');
    expect(cloudRow).toHaveTextContent('staging');
    expect(cloudRow).toHaveTextContent('Running');
    expect(within(cloudRow).queryByRole('button')).toBeNull();
    const macRow = screen.getByTestId('env-row-env-mac');
    expect(macRow).toHaveTextContent('Your machine');
    expect(screen.getByTestId('env-row-line-env-mac')).toHaveTextContent('On jono-macstudio · Connected · Ask me');
    // The per-operation switches are gone from the row (LEN-7): the level is the one setting.
    expect(macRow).not.toHaveTextContent('PageSpace may:');
    const level = within(macRow).getByRole('combobox', { name: 'Access level for jono-macstudio' });
    expect(level).toHaveValue('ask_me');
    expect(level).toBeEnabled();
    await userEvent.setup().click(within(macRow).getByRole('button', { name: 'Open mac' }));
    expect(await screen.findByTestId('env-editor-env-mac')).toBeInTheDocument();
  });

  it('LEN-11: a drive admin who did not enrol the machine sees the level on the row but cannot change it', () => {
    asAdmin();
    render(<EnvironmentsManager driveId="drive-1" canAdminister />);
    expect(within(screen.getByTestId('env-row-env-mac')).getByRole('combobox', { name: 'Access level for jono-macstudio' })).toBeDisabled();
  });

  it('LEN-11: a computer paired before levels existed shows no level on its row and asks the owner to choose one', () => {
    asOwner();
    feed([{ ...mac, accessLevel: null }]);
    render(<EnvironmentsManager driveId="drive-1" canAdminister />);
    expect(screen.getByTestId('env-row-line-env-mac')).toHaveTextContent('Connected · no access level yet');
    expect(screen.getByTestId('env-row-env-mac-access-level-select')).toHaveValue('');
  });

  it('LEN-13: the owner adds an exception for an assistant from the row, and removing one restores the computer\'s level for that assistant', async () => {
    asOwner();
    mockFetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ agents: [{ id: 'agent-1', title: 'Researcher' }] }) });
    const user = userEvent.setup();
    const first = render(<EnvironmentsManager driveId="drive-1" canAdminister />);
    const add = within(screen.getByTestId('env-row-env-mac')).getByRole('combobox', { name: 'Add an exception for an assistant' });
    // A new computer has none (LEN-13); Ask me is not offered while it is at Ask me.
    // A new computer has none (LEN-13); the drive's agent pages are offered beside the owner's assistant.
    expect(screen.queryByTestId('env-row-env-mac-exception-remove-global')).toBeNull();
    // The drive's agent pages are loaded when the owner reaches for the control — not before.
    expect([...add.querySelectorAll('option')].map((option) => option.textContent)).toEqual(['Add an exception…', 'Your assistant']);
    expect(mockFetchWithAuth).not.toHaveBeenCalled();
    await user.click(add);
    await screen.findByRole('option', { name: 'Researcher' });
    expect([...add.querySelectorAll('option')].map((option) => option.textContent)).toEqual(['Add an exception…', 'Your assistant', 'Researcher']);
    // Full access is never an exception, and Ask me is not offered while the computer is at Ask me.
    const offered = [...screen.getByTestId('env-row-env-mac-agent-exceptions').querySelectorAll('option')].map((option) => option.textContent);
    expect(offered).not.toContain('Ask me');
    expect(offered).not.toContain('Full access');
    await user.selectOptions(add, 'global');
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/api/drives/drive-1/envs/env-mac', { agentExceptions: [{ agent: 'global', level: 'no_access' }] }));
    expect(mutate).toHaveBeenCalled();

    first.unmount();
    feed([{ ...mac, agentExceptions: [{ agent: 'global', level: 'no_access' }] }]);
    render(<EnvironmentsManager driveId="drive-1" canAdminister />);
    const existing = screen.getByTestId('env-row-env-mac-agent-exceptions');
    expect(existing).toHaveTextContent('Your assistant');
    expect(within(existing).getByRole('combobox', { name: 'Exception for Your assistant' })).toHaveValue('no_access');
    expect(within(existing).getByTestId('env-row-env-mac-exception-remove-global')).toBeInTheDocument();
    await user.click(within(existing).getByRole('button', { name: 'Remove the exception for Your assistant' }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/api/drives/drive-1/envs/env-mac', { agentExceptions: [] }));
  });

  it('LEN-13: an Ask me exception stored before the computer LEFT Full access stays on the row, says it waits for Full access, and the owner can still add another assistant — the stored one rides along unchanged', async () => {
    asOwner();
    mockFetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ agents: [{ id: 'agent-1', title: 'Researcher' }] }) });
    const user = userEvent.setup();
    feed([{ ...mac, accessLevel: 'ask_me', agentExceptions: [{ agent: 'global', level: 'ask_me' }] }]);
    render(<EnvironmentsManager driveId="drive-1" canAdminister />);
    const stored = screen.getByTestId('env-row-env-mac-exception-global');
    // It does nothing at Ask me — the computer already asks — and applies again at Full access. Said, so the chip is not a puzzle.
    expect(stored).toHaveTextContent('Your assistant');
    expect(stored).toHaveTextContent('applies when this computer is at Full access');
    // Adding another assistant sends the WHOLE list, stored one included. Until the route learned to take it, this was a 400.
    const add = screen.getByTestId('env-row-env-mac-exception-add');
    await user.click(add);
    await screen.findByRole('option', { name: 'Researcher' });
    await user.selectOptions(add, 'page:agent-1');
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/api/drives/drive-1/envs/env-mac', {
      agentExceptions: [{ agent: 'global', level: 'ask_me' }, { agent: 'page', pageId: 'agent-1', level: 'no_access' }],
    }));
  });

  it('LEN-13: Ask me is offered as an exception only while the computer is at Full access, and Full access is never an exception', () => {
    asOwner();
    feed([{ ...mac, accessLevel: 'full_access', agentExceptions: [{ agent: 'global', level: 'no_access' }, { agent: 'page', pageId: 'agent-1', level: 'ask_me' }] }]);
    render(<EnvironmentsManager driveId="drive-1" canAdminister />);
    const options = [...screen.getByTestId('env-row-env-mac-agent-exceptions').querySelectorAll('option')].map((option) => option.textContent);
    expect(options).toContain('Ask me');
    expect(options).toContain('No access');
    expect(options).not.toContain('Full access');
  });

  it('a stopped machine reads Stopped on its row', () => {
    asOwner();
    feed([{ ...mac, paused: true }]);
    render(<EnvironmentsManager driveId="drive-1" canAdminister={false} />);
    expect(screen.getByTestId('env-row-env-mac')).toHaveTextContent('Stopped');
  });
});

describe('the editor — owner', () => {
  it('LEN-11: shows the access level, the effective capability from intersectCapabilities, Stop, Revoke and the activity panel; choosing a level PATCHes it and refreshes', async () => {
    asOwner();
    const user = userEvent.setup();
    render(<EnvironmentsManager driveId="drive-1" canAdminister={false} initialEnvId="env-mac" />);
    const editor = await screen.findByTestId('env-editor-env-mac');
    expect(screen.queryByTestId('env-read-only-notice')).toBeNull();
    // Owner named from the member list, not the raw id.
    await waitFor(() => expect(screen.getByTestId('env-owner-name')).toHaveTextContent('Jono'));
    // The level is ONE control: Ask me, and the owner may change it.
    const level = within(editor).getByRole('combobox', { name: 'Access level for jono-macstudio' });
    expect(level).toHaveValue('ask_me');
    expect(level).toBeEnabled();
    expect(editor).toHaveTextContent('Files only');
    expect(editor).toHaveTextContent('Full access');
    // The per-operation switches are gone (LEN-7).
    expect(within(editor).queryByRole('switch')).toBeNull();
    expect(editor).not.toHaveTextContent('Operations PageSpace may request');
    // Effective: machine advertises shell+fs, the level allows every op ⇒ read, write and exec possible, terminal (no pty) not.
    const effective = screen.getByTestId('env-effective');
    const allowed = Object.fromEntries([...effective.querySelectorAll('li')].map((li) => [li.getAttribute('data-op'), li.getAttribute('data-allowed')]));
    expect(allowed).toEqual({ fs_read: 'true', fs_write: 'false', exec: 'false', pty_open: 'false' });
    // No bindPolicy anywhere: it is not a choice.
    expect(editor.textContent).not.toMatch(/bindPolicy|Bind policy/);
    expect(screen.getByTestId('env-stop-resume')).toHaveTextContent('Stop');
    expect(screen.getByTestId('env-revoke')).toBeInTheDocument();
    expect(screen.getByTestId('activity-panel')).toBeInTheDocument();
    expect(mockPanel).toHaveBeenCalledWith(expect.objectContaining({ driveId: 'drive-1', envId: 'env-mac', enabled: true }));
    expect(mockStartEditing).toHaveBeenCalledWith('drive-env-editor-env-mac', 'form', expect.objectContaining({ componentName: 'EnvironmentEditor' }));

    // Lowering is saved at once, with nothing to confirm.
    await user.selectOptions(level, 'files_only');
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/api/drives/drive-1/envs/env-mac', { accessLevel: 'files_only' }));
    expect(mutate).toHaveBeenCalled();
  });

  it('LEN-11: choosing Full access shows the single warning and asks to confirm it once — nothing is saved until the owner confirms', async () => {
    asOwner();
    const user = userEvent.setup();
    render(<EnvironmentsManager driveId="drive-1" canAdminister={false} initialEnvId="env-mac" />);
    const editor = await screen.findByTestId('env-editor-env-mac');
    const level = within(editor).getByRole('combobox', { name: 'Access level for jono-macstudio' });
    await user.selectOptions(level, 'full_access');
    const confirm = within(editor).getByTestId('env-editor-env-mac-access-level-confirm');
    expect(confirm).toHaveTextContent('Give jono-macstudio Full access?');
    // The same warning the Desktop dialog shows.
    expect(confirm).toHaveTextContent('an agent can run any command and open terminals on this computer without asking you');
    expect(confirm).toHaveTextContent('a seatbelt for common accidents and not a boundary');
    expect(mockPatch).not.toHaveBeenCalled();
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(within(editor).queryByTestId('env-editor-env-mac-access-level-confirm')).toBeNull();
    expect(mockPatch).not.toHaveBeenCalled();
    await user.selectOptions(level, 'full_access');
    await user.click(await within(editor).findByRole('button', { name: 'Give Full access' }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/api/drives/drive-1/envs/env-mac', { accessLevel: 'full_access' }));
    expect(mutate).toHaveBeenCalled();
  });

  it('LEN-8: a Full access row carries the warning beside the level, and when the machine reports a lower level than the one chosen the editor says so', async () => {
    asOwner();
    feed([{ ...mac, accessLevel: 'full_access', effectiveAccessLevel: 'ask_me' }]);
    render(<EnvironmentsManager driveId="drive-1" canAdminister={false} initialEnvId="env-mac" />);
    const editor = await screen.findByTestId('env-editor-env-mac');
    expect(within(editor).getByTestId('env-editor-env-mac-access-level-warning')).toHaveTextContent('a seatbelt for common accidents and not a boundary');
    // LEN-9: the warning does not claim the always-ask list covers a terminal. It reads commands and file writes only.
    expect(within(editor).getByTestId('env-editor-env-mac-access-level-warning')).toHaveTextContent('Nothing typed into a terminal is examined');
    // The machine's own policy file lowered the level: said, never hidden.
    const lowered = within(editor).getByTestId('env-editor-env-mac-access-level-lowered');
    expect(lowered).toHaveTextContent('This computer reports that it applies Ask me');
    expect(lowered).not.toHaveTextContent('applies Full access');
  });

  it('a computer paired before levels existed is said to have none yet, with the Desktop guidance and the CLI command', async () => {
    asOwner();
    feed([{ ...mac, accessLevel: null }]);
    render(<EnvironmentsManager driveId="drive-1" canAdminister={false} initialEnvId="env-mac" />);
    const editor = await screen.findByTestId('env-editor-env-mac');
    expect(within(editor).getByTestId('env-access-level-unset')).toHaveTextContent('paired before access levels existed');
    expect(editor).toHaveTextContent('Choose Edit permissions for it in the PageSpace menu bar or system tray');
    expect(editor).toHaveTextContent('pagespace env policy');
  });

  it('Stop PATCHes paused: true; on a stopped machine the button reads Resume and PATCHes paused: false', async () => {
    asOwner();
    const user = userEvent.setup();
    render(<EnvironmentsManager driveId="drive-1" canAdminister={false} initialEnvId="env-mac" />);
    await user.click(await screen.findByTestId('env-stop-resume'));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/api/drives/drive-1/envs/env-mac', { paused: true }));
    feed([cloud, { ...mac, paused: true }]);
    render(<EnvironmentsManager driveId="drive-1" canAdminister={false} initialEnvId="env-mac" />);
    const resume = (await screen.findAllByTestId('env-stop-resume')).at(-1)!;
    expect(resume).toHaveTextContent('Resume');
    await user.click(resume);
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/api/drives/drive-1/envs/env-mac', { paused: false }));
  });

  it('Revoke confirms, then DELETEs the env (which revokes the machine first) and leaves the editor', async () => {
    asOwner();
    const user = userEvent.setup();
    render(<EnvironmentsManager driveId="drive-1" canAdminister={false} initialEnvId="env-mac" />);
    await user.click(await screen.findByTestId('env-revoke'));
    await user.click(await screen.findByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(mockDel).toHaveBeenCalledWith('/api/drives/drive-1/envs/env-mac?force=true'));
    await waitFor(() => expect(screen.queryByTestId('env-editor-env-mac')).toBeNull());
  });

  it('before the first hello, every capability reads not possible and the page says the machine has not connected', async () => {
    asOwner();
    feed([{ ...mac, capabilities: null, status: 'disconnected' }]);
    render(<EnvironmentsManager driveId="drive-1" canAdminister={false} initialEnvId="env-mac" />);
    const effective = await screen.findByTestId('env-effective');
    expect([...effective.querySelectorAll('li')].every((li) => li.getAttribute('data-allowed') === 'false')).toBe(true);
    expect(screen.getByText(/has not connected yet/)).toBeInTheDocument();
  });
});

describe('the editor — a drive admin who did not enrol the machine (D-6)', () => {
  it('sees the page read-only with a line naming the owner: toggles disabled, no Stop, no activity panel, but Revoke', async () => {
    asAdmin();
    render(<EnvironmentsManager driveId="drive-1" canAdminister initialEnvId="env-mac" />);
    const editor = await screen.findByTestId('env-editor-env-mac');
    await waitFor(() => expect(screen.getByTestId('env-read-only-notice')).toHaveTextContent('Jono'));
    expect(screen.getByTestId('env-read-only-notice')).toHaveTextContent(/owner/);
    // The level and the exceptions are the owner's alone (LEN-11, LEN-13): shown, disabled.
    expect(within(editor).getByRole('combobox', { name: 'Access level for jono-macstudio' })).toBeDisabled();
    expect(within(editor).getByRole('combobox', { name: 'Add an exception for an assistant' })).toBeDisabled();
    expect(screen.queryByTestId('env-stop-resume')).toBeNull();
    expect(screen.queryByTestId('activity-panel')).toBeNull();
    expect(screen.getByTestId('env-revoke')).toBeInTheDocument();
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it('a plain member who is not the owner and cannot administer gets read-only and NO Revoke either', async () => {
    mockUseAuth.mockReturnValue({ user: { id: 'user-member' } });
    render(<EnvironmentsManager driveId="drive-1" canAdminister={false} initialEnvId="env-mac" />);
    await screen.findByTestId('env-editor-env-mac');
    expect(screen.getByTestId('env-read-only-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('env-revoke')).toBeNull();
    expect(screen.queryByTestId('env-stop-resume')).toBeNull();
  });
});

describe('ownerDisplayName', () => {
  it('prefers the member name, then email, then the id; an erased owner is said so', () => {
    expect(ownerDisplayName('u1', [{ userId: 'u1', user: { name: 'Ada', email: 'a@x' } }])).toBe('Ada');
    expect(ownerDisplayName('u1', [{ userId: 'u1', user: { name: null, email: 'a@x' } }])).toBe('a@x');
    expect(ownerDisplayName('u1', [])).toBe('u1');
    expect(ownerDisplayName('u1', undefined)).toBe('u1');
    expect(ownerDisplayName(null, [])).toBe('an erased account');
  });
});
