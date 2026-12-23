import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';

vi.mock('@/imago/retained/hooks/useAuth', () => ({
  useAuth: () => ({ user: { id: 'user-1', name: 'Ada', email: 'ada@example.com' }, isLoading: false, mutate: () => {} }),
}));
vi.mock('@/imago/retained-adapters/navigation', () => ({ useRouter: () => ({ push: () => {} }), retainedRouterHref: (href: string) => href }));
vi.mock('@/hooks/useDevices', () => ({ useDevices: () => ({ devices: [], refetch: () => {} }) }));
vi.mock('@/imago/ui/settings/settings-screen/settings-screen', () => ({
  SettingsScreen: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  SettingsSection: ({ children }: { children: ReactNode }) => <section>{children}</section>,
}));
const nothing = vi.hoisted(() => () => null);
vi.mock('@/imago/retained/components/dialogs/DeleteAccountDialog', () => ({ DeleteAccountDialog: nothing, ownedOrganizationsFrom: () => undefined }));
vi.mock('@/imago/retained/components/dialogs/DriveOwnershipDialog', () => ({ DriveOwnershipDialog: nothing }));
vi.mock('@/imago/retained/components/dialogs/ImageCropperDialog', () => ({ ImageCropperDialog: nothing }));
vi.mock('@/imago/retained/components/devices/DeviceList', () => ({ DeviceList: nothing }));
vi.mock('@/components/devices/RevokeAllDevicesDialog', () => ({ RevokeAllDevicesDialog: nothing }));
vi.mock('@/imago/retained/components/oauth-grants/ConnectedAppsList', () => ({ ConnectedAppsList: nothing }));
vi.mock('@/imago/retained/components/settings/PasskeyManager', () => ({ PasskeyManager: nothing }));
vi.mock('@/imago/retained/components/agent-auth/AgentIdentityCard', () => ({ AgentIdentityCard: nothing }));
vi.mock('@/imago/retained/components/account/AppStoreSubscriptionDeletionNotice', () => ({ AppStoreSubscriptionDeletionNotice: nothing }));

const { default: AccountPage } = await import('./page');

const asksToVerify = (me: Record<string, unknown>): boolean =>
  renderToStaticMarkup(
    <SWRConfig value={{ revalidateIfStale: false, fallback: { '/api/auth/me': me, '/api/account/verification-status': { emailVerified: null } } }}>
      <AccountPage />
    </SWRConfig>,
  ).includes('Resend verification email');

describe('AccountPage: an unverified email', () => {
  test('who is asked to verify it', () => {
    const unverified = { emailVerified: null, accountType: 'human', canSendVerificationEmail: true };

    assert({
      given: 'a person; a person on a server that cannot send email; and an AI agent',
      should: 'offer the resend to the first alone',
      actual: [
        asksToVerify(unverified),
        asksToVerify({ ...unverified, canSendVerificationEmail: false }),
        asksToVerify({ ...unverified, accountType: 'agent', agent: { ownerUserId: null } }),
      ],
      expected: [true, false, false],
    });
  });
});
