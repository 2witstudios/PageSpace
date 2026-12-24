// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Dialog = { isOpen: boolean; onConfirm: (email: string) => Promise<void>; appleSignInRevocation?: string };
const spies = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), del: vi.fn(), endSession: vi.fn(), dialog: { current: null as unknown } }));

vi.mock('@/lib/auth/auth-fetch', async (original) => ({ ...(await original<typeof import('@/lib/auth/auth-fetch')>()), fetchWithAuth: spies.fetchWithAuth, del: spies.del }));
vi.mock('@/imago/retained/hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'user-1', name: 'Ada', email: 'ada@example.com' }, isLoading: false, mutate: () => {} }),
}));
vi.mock('@/imago/retained-adapters/navigation', () => ({ useRouter: () => ({ push: () => {} }), retainedRouterHref: (href: string) => `#${href}` }));
vi.mock('@/hooks/useDevices', () => ({ useDevices: () => ({ devices: [], refetch: () => {} }) }));
vi.mock('@/stores/useAuthStore', () => ({ useAuthStore: { getState: () => ({ endSession: spies.endSession }) } }));
vi.mock('@/imago/ui/settings/settings-screen/settings-screen', () => ({
  SettingsScreen: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  SettingsSection: ({ children }: { children: ReactNode }) => <section>{children}</section>,
}));
const nothing = vi.hoisted(() => () => null);
vi.mock('@/imago/retained/components/dialogs/DeleteAccountDialog', () => ({
  DeleteAccountDialog: (props: Dialog) => { spies.dialog.current = props; return null; },
  ownedOrganizationsFrom: () => undefined,
}));
vi.mock('@/imago/retained/components/dialogs/DriveOwnershipDialog', () => ({ DriveOwnershipDialog: nothing }));
vi.mock('@/imago/retained/components/dialogs/ImageCropperDialog', () => ({ ImageCropperDialog: nothing }));
vi.mock('@/imago/retained/components/devices/DeviceList', () => ({ DeviceList: nothing }));
vi.mock('@/components/devices/RevokeAllDevicesDialog', () => ({ RevokeAllDevicesDialog: nothing }));
vi.mock('@/imago/retained/components/oauth-grants/ConnectedAppsList', () => ({ ConnectedAppsList: nothing }));
vi.mock('@/imago/retained/components/settings/PasskeyManager', () => ({ PasskeyManager: nothing }));
vi.mock('@/imago/retained/components/agent-auth/AgentIdentityCard', () => ({ AgentIdentityCard: nothing }));
vi.mock('@/imago/retained/components/account/AppStoreSubscriptionDeletionNotice', () => ({ AppStoreSubscriptionDeletionNotice: nothing }));

const { default: AccountPage } = await import('./page');

const dialog = () => spies.dialog.current as Dialog;
const json = (body: unknown, ok = true) => ({ ok, json: async () => body });
const appleAnswers = (apple: () => unknown) =>
  spies.fetchWithAuth.mockImplementation(async (url: string) =>
    url === '/api/account/apple-sign-in' ? apple() : json({ soloDrives: [], multiMemberDrives: [] }));
const startDeleting = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete account' })); });

beforeEach(() => {
  render(
    <SWRConfig value={{ revalidateOnMount: false, fallback: { '/api/auth/me': {}, '/api/account/verification-status': { emailVerified: null } } }}>
      <AccountPage />
    </SWRConfig>,
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
  window.location.hash = '';
});

// App Review walks this path (Guideline 5.1.1(v)).
describe('deleting an account that signs in with Apple', () => {
  it('should hand the dialog the Apple status', async () => {
    appleAnswers(() => json({ revocation: 'manual' }));
    await startDeleting();
    expect(dialog()).toMatchObject({ isOpen: true, appleSignInRevocation: 'manual' });
  });

  it.each([
    ['refused', () => json({}, false)],
    ['lost', () => { throw new Error('offline'); }],
    ['still on its way', () => new Promise(() => undefined)],
  ])('given an answer, then one that is %s, should open the dialog again without the old answer', async (_name, second) => {
    appleAnswers(() => json({ revocation: 'automatic' }));
    await startDeleting();
    expect(dialog().appleSignInRevocation).toBe('automatic');
    appleAnswers(second);
    await startDeleting();
    expect(dialog().isOpen).toBe(true);
    expect(dialog().appleSignInRevocation).toBeUndefined();
  });

  it.each([
    ['manual', '#/auth/account-deleted?appleSignIn=manual'],
    [undefined, '#/auth/account-deleted'],
  ])('given a deletion that reports %s, should end the session and land on the page for it', async (appleSignIn, landing) => {
    vi.useFakeTimers();
    spies.del.mockResolvedValue({ appleSignIn });
    await act(async () => { await dialog().onConfirm('ada@example.com'); });
    expect(spies.del).toHaveBeenCalledWith('/api/account', { emailConfirmation: 'ada@example.com' });
    expect(spies.endSession).toHaveBeenCalled();
    act(() => { vi.runAllTimers(); });
    expect(window.location.hash).toBe(landing);
  });
});
