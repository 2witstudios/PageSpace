// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { cleanup, render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrgDriveDirectoryEntry } from '@/lib/orgs/org-api';

const mocks = vi.hoisted(() => ({
  role: 'MEMBER' as 'OWNER' | 'ADMIN' | 'MEMBER',
  drives: [] as OrgDriveDirectoryEntry[],
  mutate: vi.fn(),
  requestToJoinDrive: vi.fn(),
  useOrgRealtime: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('@/imago/retained-adapters/navigation', async (original) => ({ ...(await original<object>()), useParams: () => ({ orgId: 'org_nw' }) }));
vi.mock('sonner', () => ({ toast: { success: mocks.toastSuccess, error: vi.fn() } }));
vi.mock('@/imago/retained/hooks/useOrgs', () => ({
  useOrg: () => ({ org: { organization: { id: 'org_nw', name: 'Northwind Labs' }, viewer: { userId: 'u_me', role: mocks.role } }, isLoading: false }),
  useOrgDriveDirectory: () => ({ data: { drives: mocks.drives }, mutate: mocks.mutate }),
  useOrgRealtime: mocks.useOrgRealtime,
}));
vi.mock('@/lib/orgs/org-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orgs/org-api')>()),
  requestToJoinDrive: mocks.requestToJoinDrive,
}));

import OrgDrivesDirectoryPage from './page';

const lead = { id: 'u_lead', name: 'Priya', image: null };
const drive = (id: string, name: string, over: Partial<OrgDriveDirectoryEntry>): OrgDriveDirectoryEntry => ({
  id, name, slug: id, orgVisibility: 'OPEN', lead, joined: true, joinRequest: null, canRequest: false, ...over,
});

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.role = 'MEMBER';
  mocks.requestToJoinDrive.mockResolvedValue({ request: { id: 'jr_1' } });
  mocks.drives = [
    drive('d_open', 'Handbook', { orgVisibility: 'OPEN' }),
    drive('d_joined', 'Roadmap', { orgVisibility: 'RESTRICTED' }),
    drive('d_private', 'Payroll', { orgVisibility: 'PRIVATE' }),
    drive('d_ask', 'Finance', { orgVisibility: 'RESTRICTED', joined: false, canRequest: true }),
    drive('d_pending', 'Legal', { orgVisibility: 'RESTRICTED', joined: false, joinRequest: 'pending' }),
  ];
});

const section = (name: string) => screen.getByRole('region', { name });

describe('the org Drives directory for a plain Member (D-OW-25)', () => {
  it('DRV-6 (partial) a Member sees Open drives, drives they joined and Private drives they are on to open, and Restricted drives to ask to join', () => {
    render(<OrgDrivesDirectoryPage />);
    const mine = section('Your drives');
    for (const name of ['Handbook', 'Roadmap', 'Payroll']) {
      expect(within(mine).getByText(name)).toBeTruthy();
    }
    // Each names its drive as the choice, so opening one shows its own pages whatever was chosen before.
    expect(within(mine).getAllByRole('link', { name: 'Open' }).map((a) => a.getAttribute('href'))).toEqual([
      '/d_open?scope=drive%3Ad_open', '/d_joined?scope=drive%3Ad_joined', '/d_private?scope=drive%3Ad_private',
    ]);
    const ask = section('Ask to join');
    expect(within(ask).getByText('Finance')).toBeTruthy();
    expect(within(ask).getByRole('button', { name: 'Ask to join' })).toBeTruthy();
    expect(within(ask).getByText('Requested')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Private drives' })).toBeNull();
    // Live: the directory follows org:changed for this org.
    expect(mocks.useOrgRealtime).toHaveBeenCalledWith('org_nw');
  });

  it('DRV-6 (partial) asking to join sends the request with the note, then the directory shows Requested', async () => {
    render(<OrgDrivesDirectoryPage />);
    await userEvent.click(screen.getByRole('button', { name: 'Ask to join' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Note (optional)'), 'Quarter close');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send request' }));
    await waitFor(() => expect(mocks.requestToJoinDrive).toHaveBeenCalledWith('d_ask', 'Quarter close'));
    const shown = mocks.mutate.mock.calls[0][0]({ drives: mocks.drives }) as { drives: OrgDriveDirectoryEntry[] };
    expect(shown.drives.filter((d) => d.joinRequest === 'pending').map((d) => d.id)).toEqual(['d_ask', 'd_pending']);
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Request sent to Priya');
  });

  it('an org admin also sees the Private drives they are not on, to manage', () => {
    mocks.role = 'ADMIN';
    mocks.drives = [drive('d_secret', 'Board', { orgVisibility: 'PRIVATE', joined: false })];
    render(<OrgDrivesDirectoryPage />);
    expect(within(section('Private drives')).getByRole('link', { name: 'Manage' }).getAttribute('href')).toBe('/d_secret/settings');
  });

  it('says so when there is nothing to see', () => {
    mocks.drives = [];
    render(<OrgDrivesDirectoryPage />);
    expect(screen.getByText('Northwind Labs has no drives you can see yet.')).toBeTruthy();
  });
});
