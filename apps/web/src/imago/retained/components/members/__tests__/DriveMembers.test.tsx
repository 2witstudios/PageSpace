// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { DriveMembers } from '@/imago/retained/components/members/DriveMembers';

const mockFetchWithAuth = vi.fn();
const mockDel = vi.fn();
const mockPost = vi.fn();
vi.mock('@/lib/auth/auth-fetch', () => ({
  fetchWithAuth: (...a: unknown[]) => mockFetchWithAuth(...a),
  del: (...a: unknown[]) => mockDel(...a),
  post: (...a: unknown[]) => mockPost(...a),
}));
const mocks = vi.hoisted(() => ({ toastError: vi.fn(), toastSuccess: vi.fn() }));
vi.mock('sonner', () => ({
  toast: { error: mocks.toastError, success: mocks.toastSuccess },
}));

type SocketHandler = (p: { driveId: string }) => void;
type Sock = {
  on: (e: string, h: SocketHandler) => void;
  off: (e: string, h: SocketHandler) => void;
  __emit: (e: string, p: { driveId: string }) => void;
  __count: (e: string) => number;
};

const makeSocket = (): Sock => {
  const m = new Map<string, SocketHandler[]>();
  return {
    on: (e, h) => m.set(e, [...(m.get(e) ?? []), h]),
    off: (e, h) => m.set(e, (m.get(e) ?? []).filter((x) => x !== h)),
    __emit: (e, p) => (m.get(e) ?? []).forEach((h) => h(p)),
    __count: (e) => (m.get(e) ?? []).length,
  };
};

let socket: Sock;
vi.mock('@/imago/retained/hooks/useSocket', () => ({ useSocket: () => socket }));

type PendingInviteFixture = {
  id: string;
  email: string;
  role: 'OWNER' | 'ADMIN' | 'MEMBER';
  invitedByName: string;
  createdAt: string;
  expiresAt: string;
};

const okMembers = (
  members: unknown[],
  currentUserRole = 'OWNER',
  pendingInvites: PendingInviteFixture[] = [],
) =>
  Promise.resolve({
    ok: true,
    json: () => Promise.resolve({ currentUserRole, members, pendingInvites }),
  });

const okAgentMembers = (currentUserRole = 'OWNER') =>
  Promise.resolve({
    ok: true,
    json: () => Promise.resolve({ agentMembers: [], currentUserRole }),
  });

const okAppMembers = (currentUserRole = 'OWNER') =>
  Promise.resolve({
    ok: true,
    json: () => Promise.resolve({ appMembers: [], currentUserRole }),
  });

const okRoles = () =>
  Promise.resolve({
    ok: true,
    json: () => Promise.resolve({ roles: [] }),
  });

// fetchMembers() fires 4 parallel requests on each invocation (members, agents/members, apps/members, roles).
// On initial mount, DriveShareLinkSection adds 2 more (keyed on driveId, not socket events): its
// `Promise.allSettled` requests /share-links and /roles. It used to add only 1 here — not because
// it made one request, but because /share-links went out on plain `fetch` and was invisible to this
// spy. That plain fetch carried no Bearer, so the call 401'd on the desktop shell; moving it to
// `fetchWithAuth` is what makes it visible to this count.
const MEMBER_FETCHES = 4;
const SHARE_LINK_SECTION_FETCHES = 2;
const FETCHES_PER_CALL = MEMBER_FETCHES + SHARE_LINK_SECTION_FETCHES;

const urlAwareMock = (
  members: unknown[],
  currentUserRole = 'OWNER',
  pendingInvites: PendingInviteFixture[] = [],
) =>
  (url: string) => {
    if (url.endsWith('/agents/members')) return okAgentMembers(currentUserRole);
    if (url.endsWith('/apps/members')) return okAppMembers(currentUserRole);
    if (url.endsWith('/roles')) return okRoles();
    return okMembers(members, currentUserRole, pendingInvites);
  };

const EVENTS = ['drive:member_added', 'drive:member_removed', 'drive:member_role_changed'] as const;

describe('DriveMembers', () => {
  const originalConfirm = window.confirm;

  beforeEach(() => {
    vi.clearAllMocks();
    socket = makeSocket();
    window.confirm = vi.fn(() => true);
  });

  afterEach(() => {
    window.confirm = originalConfirm;
  });

  it('Given the component mounts, subscribes to all three drive member events', async () => {
    mockFetchWithAuth.mockImplementation(urlAwareMock([]));
    render(<DriveMembers driveId="drive-1" />);
    await screen.findByRole('heading', { name: /^People/ });
    EVENTS.forEach((e) => expect(socket.__count(e)).toBe(1));
  });

  it.each(EVENTS)('Given %s fires for current driveId, refetches the member list', async (event) => {
    mockFetchWithAuth.mockImplementation(urlAwareMock([]));
    render(<DriveMembers driveId="drive-1" />);
    await screen.findByRole('heading', { name: /^People/ });
    // DriveShareLinkSection mounts in a useEffect after currentUserRole resolves — wait for it.
    await waitFor(() => expect(mockFetchWithAuth).toHaveBeenCalledTimes(FETCHES_PER_CALL));

    socket.__emit(event, { driveId: 'drive-1' });
    // Socket event only re-triggers fetchMembers() (3 requests); /roles is keyed on driveId, not socket events.
    await waitFor(() => expect(mockFetchWithAuth).toHaveBeenCalledTimes(FETCHES_PER_CALL + MEMBER_FETCHES));
  });

  it('Does NOT refetch when the event is for a different driveId', async () => {
    mockFetchWithAuth.mockImplementation(urlAwareMock([]));
    render(<DriveMembers driveId="drive-1" />);
    await screen.findByRole('heading', { name: /^People/ });
    await waitFor(() => expect(mockFetchWithAuth).toHaveBeenCalledTimes(FETCHES_PER_CALL));

    socket.__emit('drive:member_added', { driveId: 'other' });
    await new Promise((r) => setTimeout(r, 20));
    expect(mockFetchWithAuth).toHaveBeenCalledTimes(FETCHES_PER_CALL);
  });

  it('Given the component unmounts, unsubscribes from all three events', async () => {
    mockFetchWithAuth.mockImplementation(urlAwareMock([]));
    const { unmount } = render(<DriveMembers driveId="drive-1" />);
    await screen.findByRole('heading', { name: /^People/ });
    EVENTS.forEach((e) => expect(socket.__count(e)).toBe(1));

    unmount();
    EVENTS.forEach((e) => expect(socket.__count(e)).toBe(0));
  });

});
