// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { assert } from '@/test/riteway';

// ============================================================================
// Regression test for a Codex-flagged bug: a canvas page's published URL
// depends on whether it's the drive's front page (served at the root vs its
// slug — see the publish GET route). Toggling home-page assignment updated
// only the drive store, leaving `usePublishStatusStore`'s cached url/isHomePage
// stale — the header could keep displaying (and letting Copy link copy) a
// URL that no longer matches what's actually served, until remount. The fix
// refetches this page's publish status right after the drive PATCH succeeds.
// ============================================================================

vi.mock('@/imago/retained-adapters/navigation', () => ({
  useParams: vi.fn(() => ({ driveId: 'drive_xyz' })),
}));

vi.mock('sonner', () => ({
  toast: { loading: vi.fn(() => 'toast-id'), success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/auth/auth-fetch', () => ({
  patch: vi.fn(),
}));

import { patch } from '@/lib/auth/auth-fetch';
import { CanvasHomePageSettingsSection } from '@/imago/retained/components/layout/middle-content/page-views/canvas/settings/CanvasHomePageSettingsSection';
import { useDriveStore } from '@/hooks/useDrive';
import { usePublishStatusStore } from '@/stores/usePublishStatusStore';

const mockPatch = vi.mocked(patch);

const OWNED_DRIVE = { id: 'drive_xyz', name: 'Acme', isOwned: true, homePageId: null, notFoundPageId: null } as ReturnType<typeof useDriveStore.getState>['drives'][number];

beforeEach(() => {
  mockPatch.mockReset();
  mockPatch.mockResolvedValue({});
  useDriveStore.setState({ drives: [OWNED_DRIVE], isLoading: false, lastFetched: Date.now() });
  const fetchStatusSpy = vi.fn().mockResolvedValue(undefined);
  usePublishStatusStore.setState({ statuses: new Map(), inFlight: new Map(), fetchStatus: fetchStatusSpy });
});

describe('CanvasHomePageSettingsSection — publish status refresh', () => {
  it('given a successful "Set as front page", should refetch this page\'s publish status', async () => {
    render(<CanvasHomePageSettingsSection pageId="page_1" />);

    const setHomeButton = await screen.findByRole('button', { name: 'Set as front page' });
    await userEvent.click(setHomeButton);

    assert({
      given: 'a successful drive PATCH setting this page as home',
      should: "force-refetch usePublishStatusStore's cached status for this page (its url depends on isHomePage), bypassing any already-in-flight fetch that read the row before this mutation",
      actual: vi.mocked(usePublishStatusStore.getState().fetchStatus).mock.calls,
      expected: [['page_1', { force: true }]],
    });
  });
});

describe('CanvasHomePageSettingsSection — updating the 404 page', () => {
  it('given the drive\'s 404 page, should choose it again on Update', async () => {
    useDriveStore.setState({ drives: [{ ...OWNED_DRIVE, notFoundPageId: 'page_1' }] });
    render(<CanvasHomePageSettingsSection pageId="page_1" />);

    await userEvent.click(await screen.findByRole('button', { name: 'Update 404 page' }));

    assert({
      given: 'an edited page that is already the 404 page',
      should: 'send the choice again, which renders its current content',
      actual: mockPatch.mock.calls,
      expected: [['/api/drives/drive_xyz', { notFoundPageId: 'page_1' }]],
    });
  });
});
