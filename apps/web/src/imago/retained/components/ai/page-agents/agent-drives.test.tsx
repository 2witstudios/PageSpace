// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SWRConfig } from 'swr';

vi.mock('@/hooks/useDrive', () => ({
  useDriveStore: (select: (state: unknown) => unknown) => select({ drives: [{ id: 'd-unpaid', orgId: 'o-unpaid' }, { id: 'd-paid', orgId: 'o-paid' }] }),
}));
vi.mock('@/hooks/useMyOrganizations', () => ({
  useMyOrganizations: () => ({ orgById: (id: string | null | undefined) => (id === undefined || id === null ? undefined : { id, lapsed: id === 'o-unpaid' }) }),
}));

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth, post: vi.fn(), patch: vi.fn(), del: vi.fn() }));

import { AgentDrivesCard } from '@/components/ai/page-agents/AgentDrivesCard';

const joined = (driveId: string, driveName: string, includeContext: boolean) => ({
  driveId, driveName, driveSlug: driveId, role: 'MEMBER', customRoleId: null, isHome: false, includeContext,
});

const show = async (drives: ReturnType<typeof joined>[]) => {
  fetchWithAuth.mockImplementation((url: string) =>
    Promise.resolve({ ok: true, json: () => Promise.resolve(url === '/api/drives' ? [] : { drives }) }),
  );
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <AgentDrivesCard agentPageId="a1" />
    </SWRConfig>,
  );
  await screen.findByText(drives[0]!.driveName);
};

const carries = (name: string) => screen.getByRole('switch', { name: `Carry ${name}'s workspace instructions into this agent` });

describe('the drives an agent can access, when an organization has not paid', () => {
  it('given context that is off, should not let it be turned on for the unpaid drive alone', async () => {
    await show([joined('d-unpaid', 'Late', false), joined('d-paid', 'Fine', false)]);
    expect(carries('Late')).toBeDisabled();
    expect(carries('Fine')).toBeEnabled();
  });

  it('given context that is on, should still let it be turned off and the agent removed', async () => {
    await show([joined('d-unpaid', 'Late', true)]);
    expect(carries('Late')).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Remove access to Late' })).toBeEnabled();
  });
});
