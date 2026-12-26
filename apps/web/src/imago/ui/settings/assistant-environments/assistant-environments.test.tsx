// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SWRConfig } from 'swr';
import type { AssistantEnvironmentSettings, DriveEnvApprovalDTO } from '@pagespace/lib/drive-envs/env-contract';
import { ApiRequestError } from '@/lib/auth/auth-fetch';
import { AssistantEnvironments } from './assistant-environments';

const api = vi.hoisted(() => ({ fetchJSON: vi.fn(), put: vi.fn(), del: vi.fn(), post: vi.fn(), patch: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => ({
  ...api,
  ApiRequestError: class extends Error {
    constructor(message: string, readonly status: number, readonly body?: unknown) { super(message); }
  },
}));
vi.mock('@/stores/useEditingSession', () => ({ useEditingSession: vi.fn() }));

function settings(defaultEnvironmentId: string | null): AssistantEnvironmentSettings {
  const base = { driveId: 'home', isHome: false, visibleToGlobalAssistant: true, createdAt: '2026-12-03T00:00:00.000Z' };
  return {
    homeDriveId: 'home', homeAvailable: true, localEnabled: false, defaultEnvironmentId,
    environments: [{
      env: { ...base, id: 'cloud', name: 'Project cloud', substrate: 'sprite', status: 'none' },
      canManageDrive: false, selectable: true, driveName: 'Project', revoked: false,
    }, {
      env: {
        ...base, id: 'local', name: 'Laptop', label: 'Laptop', substrate: 'local', status: 'disconnected',
        enrolled: true, ownerId: 'owner', capabilities: null, paused: false,
        serverPolicy: { ops: ['exec'], checkpoint: false },
        accessLevel: 'ask_me', effectiveAccessLevel: null, agentExceptions: [],
      },
      canManageDrive: false, selectable: false, driveName: null, revoked: false,
    }],
  };
}

function renderSettings() {
  render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}><AssistantEnvironments /></SWRConfig>);
}

beforeEach(() => vi.resetAllMocks());
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
  vi.unstubAllGlobals();
});

describe('Imago assistant environments', () => {
  it('shows the CLI option immediately in an older Windows Desktop', async () => {
    vi.stubGlobal('electron', { platform: 'win32' });
    api.fetchJSON.mockImplementation(async (url: string) => url === '/api/user/assistant-environments'
      ? { ...settings(null), localEnabled: true }
      : { approvals: [] });
    renderSettings();

    fireEvent.click(await screen.findByRole('button', { name: 'Connect this computer' }));
    expect(screen.getByRole('alert')).toHaveTextContent('This version of PageSpace Desktop cannot pair');
    expect(screen.getByRole('link', { name: 'Advanced setup with the PageSpace CLI' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Continue pairing' })).toBeNull();
  });

  it('starts on Home, shows offline state, and saves an eligible managed choice', async () => {
    api.fetchJSON.mockResolvedValue(settings(null));
    api.put.mockImplementation(async (_url, body) => {
      api.fetchJSON.mockResolvedValue(settings(body.environmentId));
      return { defaultEnvironmentId: body.environmentId };
    });
    renderSettings();
    expect(await screen.findByText('Home')).toBeVisible();
    expect(screen.getByText('Default', { exact: true })).toBeVisible();
    expect(screen.getByText('Local machine · Offline · Ask me')).toBeVisible();
    // An offline computer says what that means and what to do about it.
    expect(screen.getByText(/can’t reach this computer.*PageSpace Desktop.*Reconnect/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Set Laptop as default' })).toBeNull();
    const select = screen.getByRole('button', { name: 'Set Project cloud as default' });
    select.focus();
    expect(select).toHaveFocus();
    fireEvent.click(select);
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/api/user/assistant-environments', { environmentId: 'cloud' }));
    expect(await screen.findByRole('button', { name: 'Set Home as default' })).toBeVisible();
  });

  it('shows a missing default and offers a deliberate change back to Home', async () => {
    api.fetchJSON.mockResolvedValue(settings('missing'));
    renderSettings();
    const environments = await screen.findByRole('region', { name: 'Environments' });
    expect(await within(environments).findByRole('status')).toHaveTextContent('Your saved default is missing');
    expect(within(environments).getByRole('button', { name: 'Set Home as default' })).toBeVisible();
  });

  it('starts pairing on a managed drive and revokes a machine approval from the pane', async () => {
    vi.stubGlobal('electron', { platform: 'win32', localBridge: { openSetup: vi.fn() } });
    const approval: DriveEnvApprovalDTO = {
      id: 'approval', envId: 'local', driveId: 'home', envName: 'Laptop', envLabel: 'Laptop', userId: 'owner',
      op: 'exec', summary: 'Run a command', scope: 'until_revoked', origin: 'computer', createdAt: '2026-12-03T00:00:00.000Z',
      expiresAt: null, revokedAt: null, revokeAcknowledgedAt: null, revokePending: false,
    };
    let approvals = [approval];
    api.fetchJSON.mockImplementation(async (url: string) => {
      if (url === '/api/user/assistant-environments') return { ...settings(null), localEnabled: true };
      if (url === '/api/env-bridge/approvals') return { approvals };
      return [{ id: 'home', name: 'Home', isOwned: true }, { id: 'shared', name: 'Shared', role: 'MEMBER' }];
    });
    api.del.mockImplementation(async () => {
      approvals = [];
      return { revoked: true };
    });
    renderSettings();

    fireEvent.click(await screen.findByRole('button', { name: 'Connect this computer' }));
    const drive = await screen.findByRole('combobox', { name: 'Drive for this computer' });
    await waitFor(() => expect(drive).toHaveValue('home'));
    expect(within(drive).queryByRole('option', { name: 'Shared' })).toBeNull();
    expect(screen.getByRole<HTMLAnchorElement>('link', { name: 'Continue pairing' }).href)
      .toBe(`${window.location.origin}/account/local-envs/connect?drive=home`);

    // LEN-36: an approval the computer reported, with no record of a click, says so — and is revocable like any other.
    expect(await screen.findByText(/· Found on the computer/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke approval' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Revoke approval?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('No approvals in force.')).toBeVisible();
    expect(api.del).toHaveBeenCalledWith('/api/env-bridge/approvals/approval');
  });

  it('shows machine eligibility and keeps a revoked or offline default visible', async () => {
    const fixture = settings('local');
    const row = fixture.environments[1];
    if (!row || row.env.substrate !== 'local') throw new Error('Expected the local fixture');
    const machine = row.env;
    const connected = { ...machine, status: 'connected' as const };
    api.fetchJSON.mockResolvedValue({ ...fixture, environments: [row,
      { ...row, revoked: true, env: { ...machine, id: 'revoked', label: 'Revoked laptop' } },
      { ...row, env: { ...machine, id: 'pending', enrolled: false } },
      { ...row, env: { ...machine, id: 'paused', paused: true } },
      { ...row, env: { ...machine, id: 'connecting', status: 'connecting' } },
      { ...row, env: { ...connected, id: 'hidden', visibleToGlobalAssistant: false } },
      { ...row, env: { ...connected, id: 'no-ops', serverPolicy: { checkpoint: false, ops: [] } } },
      { ...row, env: { ...connected, id: 'unavailable' } },
      { ...row, selectable: true, env: { ...connected, id: 'online', label: 'Online computer' } },
    ] });
    renderSettings();
    expect(await screen.findByText('Default unavailable')).toBeVisible();
    // A machine that has nothing to apply a level to shows its status alone; every other one shows its level too.
    for (const status of ['Revoked', 'Awaiting enrollment']) {
      expect(screen.getByText(`Local machine · ${status}`, { exact: true })).toBeVisible();
    }
    for (const status of ['Stopped', 'Connecting', 'Offline']) {
      expect(screen.getByText(`Local machine · ${status} · Ask me`, { exact: true })).toBeVisible();
    }
    // LEN-11: a connected or offline machine shows its status and its level on ONE line — the same line Classic shows —
    // and nothing says "assistant access off" or "no operations allowed" any more: the level is the one setting.
    expect(screen.getByText('Local machine · Offline · Ask me', { exact: true })).toBeVisible();
    expect(screen.getAllByText('Local machine · Connected · Ask me', { exact: true })).toHaveLength(4);
    // Only the one that is offline: not the revoked, stopped, connecting or connected ones.
    expect(screen.getAllByText(/can’t reach this computer/)).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(/assistant access off|no operations allowed|Operations PageSpace may request/);
    expect(screen.queryByLabelText('Manage Revoked laptop')).toBeNull();
    expect(screen.getByRole('button', { name: 'Set Online computer as default' })).toBeVisible();
  });

  it('LEN-11: the level is ONE control on the machine\'s row, changeable without opening Manage, and choosing Full access asks once', async () => {
    api.fetchJSON.mockResolvedValue(settings('local'));
    renderSettings();
    const row = (await screen.findByRole('combobox', { name: 'Access level for Laptop' })).closest<HTMLElement>('[data-testid="env-access-local"]');
    if (!row) throw new Error('Expected the row controls');
    const level = within(row).getByRole('combobox', { name: 'Access level for Laptop' });
    expect(level).toHaveValue('ask_me');
    // The per-operation checkboxes are gone; nothing of the level is hidden behind "Manage".
    expect(screen.queryByText('Operations PageSpace may request')).toBeNull();
    expect(within(row).queryByTestId('env-local-access-level-confirm')).toBeNull();
    fireEvent.change(level, { target: { value: 'files_only' } });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/drives/home/envs/local', { accessLevel: 'files_only' }));
    expect(within(row).queryByTestId('env-local-access-level-confirm')).toBeNull();

    fireEvent.change(level, { target: { value: 'full_access' } });
    const confirm = within(row).getByTestId('env-local-access-level-confirm');
    expect(confirm).toHaveTextContent('Give Laptop Full access?');
    expect(confirm).toHaveTextContent('a seatbelt for common accidents and not a boundary');
    expect(api.patch).toHaveBeenCalledTimes(1);
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(within(row).queryByTestId('env-local-access-level-confirm')).toBeNull();
    expect(api.patch).toHaveBeenCalledTimes(1);
    fireEvent.change(level, { target: { value: 'full_access' } });
    fireEvent.click(within(row).getByRole('button', { name: 'Give Full access' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/drives/home/envs/local', { accessLevel: 'full_access' }));
  });

  it('LEN-13: the owner adds an exception for the assistant from the row, and Ask me appears as a choice only on a Full access computer', async () => {
    const fixture = settings('local');
    const local = fixture.environments[1];
    if (!local) throw new Error('Expected the local fixture');
    api.fetchJSON.mockResolvedValue({ ...fixture, environments: [
      { ...local, env: { ...local.env, substrate: 'local', id: 'asking', label: 'Asking computer', accessLevel: 'ask_me', agentExceptions: [] } },
      { ...local, env: { ...local.env, substrate: 'local', id: 'full', label: 'Full computer', accessLevel: 'full_access', agentExceptions: [{ agent: 'global', level: 'no_access' }] } },
    ] });
    renderSettings();
    const addControls = await screen.findAllByRole('combobox', { name: 'Add an exception for an assistant' });
    const asking = addControls[0]!.closest<HTMLElement>('[data-testid="env-access-asking"]');
    if (!asking) throw new Error('Expected the asking row');
    // Adding picks the assistant; the exception it adds is No access — the only one offered while the computer is at Ask me.
    expect([...asking.querySelector('[data-testid="env-asking-agent-exceptions"]')!.querySelectorAll('option')].map((option) => option.textContent)).toEqual(['Add an exception…', 'Your assistant']);
    fireEvent.change(within(asking).getByRole('combobox', { name: 'Add an exception for an assistant' }), { target: { value: 'global' } });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/drives/home/envs/asking', { agentExceptions: [{ agent: 'global', level: 'no_access' }] }));

    const full = screen.getByTestId('env-access-full');
    expect(within(full).getByRole('combobox', { name: 'Exception for Your assistant' })).toHaveValue('no_access');
    expect([...full.querySelectorAll('option')].map((option) => option.textContent)).toContain('Ask me');
    fireEvent.change(within(full).getByRole('combobox', { name: 'Exception for Your assistant' }), { target: { value: 'ask_me' } });
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/drives/home/envs/full', { agentExceptions: [{ agent: 'global', level: 'ask_me' }] }));
    fireEvent.click(within(full).getByRole('button', { name: 'Remove the exception for Your assistant' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/drives/home/envs/full', { agentExceptions: [] }));
  });

  it('keeps Home beside managed environments and uses the normal drive settings actions', async () => {
    const fixture = settings(null);
    const cloud = fixture.environments[0];
    if (!cloud || cloud.env.substrate !== 'sprite') throw new Error('Expected the managed fixture');
    api.fetchJSON.mockResolvedValue({ ...fixture, environments: [
      { ...cloud, env: { ...cloud.env, id: 'home', isHome: true, status: 'running' } },
      { ...cloud, canManageDrive: true, env: { ...cloud.env, status: 'stopped' } },
      { ...cloud, selectable: false, driveName: null, env: { ...cloud.env, id: 'restricted', name: 'Restricted' } },
    ] });
    api.post.mockResolvedValue({});
    api.patch.mockResolvedValue({});
    renderSettings();

    expect(await screen.findByText('Personal managed environment · Running')).toBeVisible();
    expect(screen.getByText('Project · Stopped')).toBeVisible();
    expect(screen.getByText('Managed environment · Unavailable to the assistant')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Set Restricted as default' })).toBeNull();

    const create = screen.getByRole('button', { name: 'Create environment' });
    expect(create).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'New managed environment in Home' }), { target: { value: '  Research  ' } });
    fireEvent.click(create);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/drives/home/envs', { name: 'Research' }));

    fireEvent.click(screen.getByLabelText('Manage Project cloud'));
    const rename = await screen.findByRole('button', { name: 'Rename' });
    expect(rename).toBeDisabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Environment name' }), { target: { value: 'Renamed cloud' } });
    fireEvent.click(rename);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/api/drives/home/envs/cloud', { name: 'Renamed cloud' }));
  });

  it('reports permission denial and can retry into an empty collection', async () => {
    api.fetchJSON.mockRejectedValueOnce(new ApiRequestError('Forbidden', 403))
      .mockResolvedValue({ ...settings(null), homeAvailable: false, environments: [] });
    renderSettings();
    expect(await screen.findByRole('alert')).toHaveTextContent('You do not have permission to manage these environments.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No other environments are available.')).toBeVisible();
    expect(screen.getByText('Default unavailable')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Create environment' })).toBeNull();
  });

  it('brings the computer a link named into view and focuses it (IMX-2.1)', async () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
    api.fetchJSON.mockImplementation(async (url: string) => url === '/api/user/assistant-environments' ? settings(null) : { approvals: [] });
    render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}><AssistantEnvironments localOnly focusEnvId="local" /></SWRConfig>);
    expect(await screen.findByRole('group', { name: 'Laptop' })).toHaveFocus();
    expect(scrollIntoView).toHaveBeenCalledOnce();
  });

  it('says so when the computer a link named is not in the list', async () => {
    api.fetchJSON.mockImplementation(async (url: string) => url === '/api/user/assistant-environments' ? settings(null) : { approvals: [] });
    render(<SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}><AssistantEnvironments localOnly focusEnvId="gone" /></SWRConfig>);
    expect(await screen.findByText(/isn’t one of yours/)).toBeVisible();
  });
});
