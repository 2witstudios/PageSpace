// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SWRConfig } from 'swr';
import type { AssistantEnvironmentSettings, DriveEnvApprovalDTO } from '@pagespace/lib/drive-envs/env-contract';
import { ApiRequestError } from '@/retained/lib/auth/auth-fetch';
import { AssistantEnvironments } from './assistant-environments';

const api = vi.hoisted(() => ({ fetchJSON: vi.fn(), put: vi.fn(), del: vi.fn(), post: vi.fn(), patch: vi.fn() }));
vi.mock('@/retained/lib/auth/auth-fetch', () => ({
  ...api,
  ApiRequestError: class extends Error {
    constructor(message: string, readonly status: number, readonly body?: unknown) { super(message); }
  },
}));
vi.mock('@/retained/stores/useEditingSession', () => ({ useEditingSession: vi.fn() }));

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
    expect(screen.getByText('Local machine · Offline')).toBeVisible();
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
      op: 'exec', summary: 'Run a command', scope: 'until_revoked', createdAt: '2026-12-03T00:00:00.000Z',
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
      .toBe(`${window.location.origin}/imago/account/local-envs/connect?drive=home`);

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
    for (const status of ['Revoked', 'Awaiting enrollment', 'Stopped', 'Connecting', 'Offline', 'Connected · assistant access off',
      'Connected · no operations allowed', 'Connected · unavailable to the assistant', 'Connected']) {
      expect(screen.getByText(`Local machine · ${status}`, { exact: true })).toBeVisible();
    }
    expect(screen.queryByLabelText('Manage Revoked laptop')).toBeNull();
    expect(screen.getByRole('button', { name: 'Set Online computer as default' })).toBeVisible();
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
});
