// @vitest-environment jsdom
import { act } from 'react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { LockedDrive } from '@/imago/retained/components/auth/OrgReauthenticationPrompt';
import { useOrgReauthStore } from '@/stores/useOrgReauthStore';
import { click, mount, unmountAll } from '@/imago/ui/test-support/dom';
import { LockedDrives } from './locked-drives';

const mocks = vi.hoisted(() => ({ fetchJSON: vi.fn(), refreshDrives: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchJSON: mocks.fetchJSON }));
vi.mock('@/hooks/useDrive', () => ({
  useDriveStore: (selector: (state: { refreshDrives: () => void }) => unknown) => selector({ refreshDrives: mocks.refreshDrives }),
}));

const passkey: LockedDrive = { driveId: 'd1', driveName: 'Roadmap', orgId: 'org_nw', orgName: 'Northwind', code: 'org_strong_sign_in_required' };
const signIn: LockedDrive = { driveId: 'd2', driveName: 'Budget', orgId: 'org_ac', orgName: null, code: 'org_reauthentication_required' };

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

const mountSection = async (): Promise<HTMLElement> => {
  const container = mount(
    <SWRConfig value={{ provider: () => new Map(), focusThrottleInterval: 0, dedupingInterval: 0, shouldRetryOnError: false }}>
      <LockedDrives />
    </SWRConfig>,
  );
  await settle();
  return container;
};

const show = (locked: readonly LockedDrive[]): Promise<HTMLElement> => {
  mocks.fetchJSON.mockResolvedValue({ locked });
  return mountSection();
};

/** The person comes back to this tab, where SWR reads again. */
const comeBack = async () => {
  act(() => { window.dispatchEvent(new Event('focus')); });
  await settle();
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

  test('given a drive unlocked in another tab, should read the main list again on coming back', async () => {
    const container = await show([passkey, signIn]);
    expect(mocks.refreshDrives).not.toHaveBeenCalled();

    await comeBack();
    expect(mocks.refreshDrives).not.toHaveBeenCalled();

    mocks.fetchJSON.mockResolvedValue({ locked: [passkey] });
    await comeBack();
    expect(container.textContent).not.toContain('Budget');
    expect(mocks.refreshDrives).toHaveBeenCalledTimes(1);
  });

  test('given the request failed, should say so and offer to try again', async () => {
    mocks.fetchJSON.mockRejectedValue(new Error('offline'));
    const container = await mountSection();
    expect(container.textContent).toContain('Couldn’t check for drives your organization has locked.');

    mocks.fetchJSON.mockResolvedValue({ locked: [passkey] });
    const again = container.querySelector('button');
    if (again === null) throw new Error('Try again is missing');
    click(again);
    await settle();
    expect(container.textContent).toContain('Roadmap');
    expect(container.textContent).not.toContain('Couldn’t check');
  });
});
