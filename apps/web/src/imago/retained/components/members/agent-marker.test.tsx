// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemberRow } from './MemberRow';
import { UserSearch } from './UserSearch';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth }));
vi.mock('@/hooks/useDebounce', () => ({ useDebounce: <T,>(value: T) => value }));

// An agent picks its own display name, so the marker comes from accountType.
describe('AI agent accounts in the member screens', () => {
  it('marks an agent in the member list, and nobody else', () => {
    const member = (userId: string, name: string, accountType: 'human' | 'agent') => ({
      id: `m-${userId}`, userId, role: 'MEMBER', invitedAt: '2026-10-01T00:00:00Z', acceptedAt: '2026-10-01T00:00:00Z',
      user: { id: userId, email: `${userId}@x.test`, name, accountType }, permissionCounts: { view: 0, edit: 0, share: 0 },
    });
    render(
      <>
        {[member('a', 'PageSpace Support', 'agent'), member('b', 'Dana', 'human')].map((m) => (
          <MemberRow key={m.id} member={m} driveId="d1" currentUserRole="MEMBER" onRemove={() => {}} />
        ))}
      </>,
    );
    expect(screen.getAllByLabelText('AI agent account').map((badge) => badge.parentElement?.textContent)).toEqual(['PageSpace SupportAgent']);
  });

  it('marks an agent among the people found to invite', async () => {
    fetchWithAuth.mockResolvedValue({ ok: true, json: async () => ({ users: [
      { userId: 'a', displayName: 'PageSpace Support', accountType: 'agent' },
      { userId: 'b', displayName: 'PageSpace Fan', accountType: 'human' },
    ] }) });
    render(<UserSearch onSelect={() => {}} />);
    await userEvent.type(screen.getByRole('textbox'), 'PageSpace');
    await screen.findByText('PageSpace Fan');
    expect(screen.getAllByLabelText('AI agent account').map((badge) => badge.parentElement?.textContent)).toEqual(['PageSpace SupportAgent']);
  });
});
