import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import GeneralSettingsPage from './page';
const state = vi.hoisted(() => ({ drives: [{ id: 'd1', name: 'Design', kind: 'STANDARD', ownerId: 'u1', orgId: 'o1', orgVisibility: 'OPEN', role: 'ADMIN', isOwned: false, isTrashed: false }], isLoading: false, fetchDrives: vi.fn(), updateDrive: vi.fn() }));
vi.mock('@/imago/retained-adapters/navigation', async importOriginal => ({ ...(await importOriginal<typeof import('@/imago/retained-adapters/navigation')>()), useParams: () => ({ driveId: 'd1' }), useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/imago/retained/hooks/useDrive', () => ({ useDriveStore: (select: (s: typeof state) => unknown) => select(state) }));
vi.mock('@/imago/retained/hooks/usePageTree', () => ({ usePageTree: () => ({ tree: [] }) }));
vi.mock('@/imago/retained/hooks/useDriveWallet', () => ({ useDriveWallet: () => ({ read: null, isLoading: false }) }));
vi.mock('@/imago/ui/settings/imago-access/imago-access-section', () => ({ ImagoAccessSection: () => null }));
vi.mock('@/imago/retained/hooks/useMyOrganizations', () => ({ useMyOrganizations: () => ({ organizations: [{ id: 'o1', name: 'Team', slug: 'team', avatarUrl: null, role: 'ADMIN' }], orgById: (id: string) => id === 'o1' ? { id, name: 'Team', role: 'ADMIN' } : null }) }));
vi.mock('@/imago/retained/components/common/PagePickerPopover', () => ({ PagePickerPopover: () => null }));
vi.mock('swr', () => ({
  useSWRConfig: () => ({ mutate: vi.fn() }),
  default: (key: string) => ({
    data: key === '/api/drives/d1'
      ? state.drives[0]
      : { members: [{ id: 'm1', userId: 'u1', source: 'lead', user: { id: 'u1', email: 'lead@example.com', name: 'Ada' } }] },
    mutate: vi.fn(),
  }),
}));
test('General shows Appearance below Drive name and retains the Organization ownership and billing card', () => {
  const markup = renderToStaticMarkup(<GeneralSettingsPage />);
  expect(markup).toContain('Organization');
  expect(markup).toContain('Team');
  expect(markup).toContain('Ada');
  expect(markup).toContain('Basic drive settings');
  expect(markup).toMatch(/<section aria-label="Drive name"[\s\S]*?<\/section><section aria-label="Appearance"/);
  expect(markup).toContain('Upload image');
});
