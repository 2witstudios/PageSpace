// @vitest-environment jsdom
import { act } from 'react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { LockedDrive } from '@/imago/retained/components/auth/OrgReauthenticationPrompt';
import { useOrgReauthStore } from '@/stores/useOrgReauthStore';
import { click, mount, unmountAll } from '@/imago/ui/test-support/dom';
import { LockedDrives } from './locked-drives';

const mocks = vi.hoisted(() => ({ fetchJSON: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchJSON: mocks.fetchJSON }));

const passkey: LockedDrive = { driveId: 'd1', driveName: 'Roadmap', orgId: 'org_nw', orgName: 'Northwind', code: 'org_strong_sign_in_required' };
const signIn: LockedDrive = { driveId: 'd2', driveName: 'Budget', orgId: 'org_ac', orgName: null, code: 'org_reauthentication_required' };

const show = async (locked: readonly LockedDrive[]): Promise<HTMLElement> => {
  mocks.fetchJSON.mockResolvedValue({ locked });
  const container = mount(<SWRConfig value={{ provider: () => new Map() }}><LockedDrives /></SWRConfig>);
  await act(async () => { await Promise.resolve(); });
  return container;
};

beforeEach(() => act(() => useOrgReauthStore.getState().dismiss()));
afterEach(() => {
  unmountAll();
  vi.clearAllMocks();
});

describe('LockedDrives (D-OW-45)', () => {
  test('given drives an organization locked, should name each with its organization and what opens it', async () => {
    const container = await show([passkey, signIn]);
    expect(mocks.fetchJSON).toHaveBeenCalledWith('/api/drives/locked');
    expect(container.textContent).toContain('Roadmap');
    expect(container.textContent).toContain('Northwind · Use your passkey');
    expect(container.textContent).toContain('Budget');
    expect(container.textContent).toContain('Organization · Sign in again');
  });

  test("given Unlock, should ask for that drive's organization only", async () => {
    const container = await show([passkey, signIn]);
    const unlock = container.querySelector<HTMLButtonElement>('button[aria-label="Unlock Budget"]');
    if (unlock === null) throw new Error('Unlock Budget is missing');
    click(unlock);
    expect(useOrgReauthStore.getState().denials).toEqual([{ code: 'org_reauthentication_required', orgId: 'org_ac' }]);
  });

  test('given nothing locked, should show nothing', async () => {
    expect((await show([])).innerHTML).toBe('');
  });
});
