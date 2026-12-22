// @vitest-environment jsdom
/**
 * Slice 4c — a website login's Permissions dialog shows its saved sign-in settings, and saving them goes to the
 * session-policy route (with the step-up retry `sendAccountChange` runs when the server says it widens). Scheduled
 * reuse is offered only once reuse without asking is on.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';

afterEach(cleanup);

const SETTINGS_REF = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
const mockPost = vi.hoisted(() => vi.fn(async (_url: string, body: unknown) => ({ settings: { ...SETTINGS_REF.current, sessionPolicy: body } })));
const settings = {
  account: { id: 'acct_login', kind: 'password', name: 'Shop', ownerKind: 'agent_page', providerSlug: null, allowedOrigins: ['https://shop.example:443'], acknowledgment: 'dedicated_agent_account', status: 'active', upstreamRevocation: null, lastUsedAt: null, createdAt: 1, revokedAt: null, ready: true, publicKey: null, loginName: 'agent', signedInUntil: null },
  autoApprove: null,
  usesThisHour: null,
  sessionPolicy: { maxAgeDays: 7, reuseWithoutAsking: false, allowScheduled: false },
  bindings: [],
  delegations: [],
  canBind: false,
};
SETTINGS_REF.current = settings;

vi.mock('@/imago/retained/hooks/useAgentAccountSettings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/imago/retained/hooks/useAgentAccountSettings')>();
  return { ...actual, useAgentAccountSettings: () => ({ settings: SETTINGS_REF.current, isLoading: false, error: undefined, mutate: vi.fn(async () => undefined) }) };
});
vi.mock('@/imago/retained/hooks/page-agents/usePageAgents', () => ({ usePageAgents: () => ({ allAgents: [] }) }));
vi.mock('@/imago/retained/lib/auth/auth-fetch', () => ({ post: mockPost, patch: vi.fn(), del: vi.fn(), fetchWithAuth: vi.fn(), ApiRequestError: class extends Error {} }));
vi.mock('@/imago/retained/lib/auth/step-up-ceremony', () => ({ attemptStepUp: vi.fn() }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

import { AgentAccountPermissionsDialog } from '../AgentAccountPermissionsDialog';

beforeEach(() => mockPost.mockClear());

describe('AgentAccountPermissionsDialog — saved sign-in', () => {
  it('given a website login, should show the saved sign-in settings, offer scheduled reuse only with reuse on, and save them to the session-policy route', async () => {
    render(<AgentAccountPermissionsDialog accountId="acct_login" ownerAgentPageId="page_a" open onOpenChange={() => undefined} onChanged={() => undefined} />);
    const scheduled = screen.getByLabelText(/Scheduled runs and workflows you start may reuse it/);
    const scheduledDisabledFirst = scheduled.hasAttribute('disabled');
    fireEvent.click(screen.getByLabelText(/Reuse it without asking/));
    fireEvent.click(screen.getByLabelText(/Scheduled runs and workflows you start may reuse it/));
    fireEvent.click(screen.getByRole('button', { name: 'Save sign-in settings' }));
    // While the save is in flight the controls are locked, so no edit can be lost to the reply.
    const lockedWhileSaving = screen.getByLabelText(/Reuse it without asking/).hasAttribute('disabled');
    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    expect({ scheduledDisabledFirst, lockedWhileSaving, call: mockPost.mock.calls[0] }).toEqual({
      scheduledDisabledFirst: true,
      lockedWhileSaving: true,
      call: ['/api/agent-accounts/acct_login/session-policy', { maxAgeDays: 7, reuseWithoutAsking: true, allowScheduled: true }],
    });
  });
});
