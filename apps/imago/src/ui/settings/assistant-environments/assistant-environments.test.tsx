// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SWRConfig } from 'swr';
import type { AssistantEnvironmentSettings } from '@pagespace/lib/drive-envs/env-contract';
import { AssistantEnvironments } from './assistant-environments';

const api = vi.hoisted(() => ({ fetchJSON: vi.fn(), put: vi.fn() }));
vi.mock('@/retained/lib/auth/auth-fetch', () => ({
  ...api,
  ApiRequestError: class extends Error {},
  del: vi.fn(),
  patch: vi.fn(),
  post: vi.fn(),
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
afterEach(cleanup);

describe('Imago assistant environments', () => {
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
});
