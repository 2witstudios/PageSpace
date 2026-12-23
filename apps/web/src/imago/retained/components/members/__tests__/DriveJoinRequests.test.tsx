// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrgDriveDirectoryEntry } from '@/imago/retained/lib/orgs/org-api';
import type { Drive } from '@/imago/retained/hooks/useDrive';

const mocks = vi.hoisted(() => ({
  role: 'MEMBER' as 'OWNER' | 'ADMIN' | 'MEMBER',
  lapsed: false,
  fetchJSON: vi.fn(),
  patch: vi.fn(),
  directory: [] as OrgDriveDirectoryEntry[],
}));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/imago/retained/hooks/useMyOrganizations', () => ({ useMyOrganizations: () => ({ orgById: (id: string | null | undefined) => (id ? { id, role: mocks.role } : null) }) }));
vi.mock('@/imago/retained/hooks/useOrgLapsed', () => ({ useOrgLapsed: () => mocks.lapsed, LAPSED_LOOSEN_NOTE: 'Paused while unpaid.' }));
vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({
  fetchJSON: mocks.fetchJSON,
  fetchWithAuth: vi.fn(),
  post: vi.fn(),
  patch: mocks.patch,
  put: vi.fn(),
  del: vi.fn(),
  ApiRequestError: class extends Error {},
}));

vi.mock('@/imago/retained-adapters/navigation', () => ({ useParams: () => ({ driveId: 'd_fin', orgId: 'org_nw' }) }));
vi.mock('@/imago/retained-adapters/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }));
vi.mock('@/imago/retained/hooks/useOrgs', () => ({
  useOrg: () => ({ org: { organization: { id: 'org_nw', name: 'Northwind' }, viewer: { userId: 'u_me', role: mocks.role } }, isLoading: false }),
  useOrgDriveDirectory: () => ({ data: { drives: mocks.directory }, mutate: vi.fn() }),
  useOrgRealtime: () => undefined,
}));
vi.mock('../DriveMembers', () => ({ DriveMembers: ({ refreshKey }: { refreshKey?: number }) => <div data-testid="members">{refreshKey}</div> }));

import { DriveJoinRequests } from '../DriveJoinRequests';
import OrgDrivesPage from '@/imago/retained/app/orgs/[orgId]/drives/page';
import MembersPage from '@/imago/retained/app/dashboard/[driveId]/members/page';
import { useDriveStore } from '@/imago/retained/hooks/useDrive';

const drive = (over: Partial<Drive>): Drive => ({
  id: 'd_fin', name: 'Finance', slug: 'finance', ownerId: 'u_lead', isTrashed: false, trashedAt: null,
  createdAt: '', updatedAt: '', isOwned: false, orgId: 'org_nw', orgVisibility: 'RESTRICTED', ...over,
});
const request = { id: 'jr_1', userId: 'u_marcus', name: 'Marcus', email: 'marcus@example.com', image: null, message: 'Quarter close', requestedAt: '2026-10-01T00:00:00Z' };
const renderCard = (d: Drive) => render(<SWRConfig value={{ provider: () => new Map() }}><DriveJoinRequests drive={d} /></SWRConfig>);

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.role = 'MEMBER';
  mocks.lapsed = false;
  mocks.directory = [];
  mocks.fetchJSON.mockResolvedValue({ requests: [request] });
  mocks.patch.mockResolvedValue({ admitted: true });
});

describe('join requests on a Restricted drive', () => {
  it('DRV-6 (partial) the drive lead sees pending requests with the note and approves one', async () => {
    renderCard(drive({ isOwned: true }));
    expect(await screen.findByText('Marcus')).toBeTruthy();
    expect(screen.getByText(/Quarter close/)).toBeTruthy();
    expect(mocks.fetchJSON).toHaveBeenCalledWith('/api/drives/d_fin/join-requests');
    await userEvent.click(screen.getByRole('button', { name: 'Approve Marcus' }));
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith('/api/drives/d_fin/join-requests/jr_1', { decision: 'approve' }));
  });

  it('DRV-6 (partial) an org Admin who is not the lead declines one', async () => {
    mocks.role = 'ADMIN';
    renderCard(drive({}));
    await userEvent.click(await screen.findByRole('button', { name: 'Decline Marcus' }));
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith('/api/drives/d_fin/join-requests/jr_1', { decision: 'deny' }));
  });

  it('UI-11 (partial) a plain Member sees no requests, and none are fetched', () => {
    const { container } = renderCard(drive({}));
    expect(container.textContent).toBe('');
    expect(mocks.fetchJSON).not.toHaveBeenCalled();
  });

  it('while the org is unpaid, approving pauses and declining still works (D-OW-33)', async () => {
    mocks.lapsed = true;
    renderCard(drive({ isOwned: true }));
    expect((await screen.findByRole('button', { name: 'Approve Marcus' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Decline Marcus' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('IMX-3.18 the Members screen shows them above the members', async () => {
    useDriveStore.setState({ drives: [drive({ isOwned: true })], isLoading: false, fetchDrives: async () => undefined });
    render(<SWRConfig value={{ provider: () => new Map() }}><MembersPage /></SWRConfig>);
    const approve = await screen.findByRole('button', { name: 'Approve Marcus' });
    expect(approve.compareDocumentPosition(screen.getByTestId('members')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId('members').textContent).toBe('0');
    await userEvent.click(approve);
    await waitFor(() => expect(screen.getByTestId('members').textContent).toBe('1'));
  });

  it('IMX-3.18 a request somebody else answered leaves the list', async () => {
    mocks.patch.mockRejectedValue(new Error('gone'));
    mocks.fetchJSON.mockResolvedValueOnce({ requests: [request] }).mockResolvedValue({ requests: [] });
    renderCard(drive({ isOwned: true }));
    await userEvent.click(await screen.findByRole('button', { name: 'Approve Marcus' }));
    await waitFor(() => expect(screen.queryByText('Marcus')).toBeNull());
  });

  const finance: OrgDriveDirectoryEntry = {
    id: 'd_fin', name: 'Finance', slug: 'finance', orgVisibility: 'RESTRICTED', lead: { id: 'u_lead', name: 'Lena', image: null },
    joined: false, joinRequest: 'pending', canRequest: false,
  };
  const renderDrives = () => render(<SWRConfig value={{ provider: () => new Map() }}><OrgDrivesPage /></SWRConfig>);

  it('IMX-3.18 an org Admin who has not joined the drive answers from the org Drives page, never their own request', async () => {
    mocks.role = 'ADMIN';
    mocks.directory = [finance, { ...finance, id: 'd_open', name: 'Open', orgVisibility: 'OPEN' }];
    mocks.fetchJSON.mockResolvedValue({ requests: [request, { ...request, id: 'jr_me', userId: 'u_me', name: 'Me' }] });
    renderDrives();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve Marcus' }));
    await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith('/api/drives/d_fin/join-requests/jr_1', { decision: 'approve' }));
    expect(screen.queryByRole('button', { name: 'Approve Me' })).toBeNull();
    expect(mocks.fetchJSON.mock.calls.every(([url]) => url === '/api/drives/d_fin/join-requests')).toBe(true);
  });

  it('IMX-3.18 a plain Member of the org is asked nothing on the Drives page', () => {
    mocks.directory = [finance];
    renderDrives();
    expect(screen.getByText('Finance')).toBeTruthy();
    expect(mocks.fetchJSON).not.toHaveBeenCalled();
  });

  it('IMX-3.18 a failed read says so and can be tried again', async () => {
    mocks.fetchJSON.mockRejectedValueOnce(new Error('down'));
    renderCard(drive({ isOwned: true }));
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Marcus')).toBeTruthy();
  });

  it('IMX-3.18 an answered row cannot be answered twice while the list is read again', async () => {
    let reread!: (value: unknown) => void;
    mocks.fetchJSON.mockResolvedValueOnce({ requests: [request] }).mockReturnValue(new Promise((resolve) => (reread = resolve)));
    renderCard(drive({ isOwned: true }));
    const approve = await screen.findByRole('button', { name: 'Approve Marcus' }) as HTMLButtonElement;
    await userEvent.click(approve);
    await waitFor(() => expect(mocks.fetchJSON).toHaveBeenCalledTimes(2));
    expect(approve.disabled).toBe(true);
    reread({ requests: [] });
    await waitFor(() => expect(screen.queryByText('Marcus')).toBeNull());
  });
});
