// @vitest-environment jsdom
import { afterEach, describe, test, vi } from 'vitest';
import { assert } from 'riteway/vitest';
import { click, mount, unmountAll } from '@/ui/test-support/dom';

const fixtures = vi.hoisted(() => ({
  accounts: [
    {
      id: 'a1',
      name: 'Stripe (test mode)',
      status: 'active',
      ready: true,
      acknowledgment: 'dedicated_agent_account',
      allowedOrigins: ['https://api.stripe.com'],
      lastUsedAt: null,
    },
    {
      id: 'a2',
      name: 'Linear',
      status: 'active',
      ready: false,
      acknowledgment: 'dedicated_agent_account',
      allowedOrigins: ['https://api.linear.app'],
      lastUsedAt: null,
    },
  ] as Array<Record<string, unknown>>,
}));

vi.mock('@/retained/hooks/useAgentAccounts', () => ({
  agentAccountsUrl: () => '/api/agents/custom/accounts',
  useAgentAccounts: () => ({
    configured: true,
    accounts: fixtures.accounts,
    isLoading: false,
    error: undefined,
    mutate: vi.fn(),
  }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/retained/lib/auth/auth-fetch', () => ({ post: vi.fn() }));

const { AgentAccountsPanel } = await import('./AgentAccountsPanel');

afterEach(unmountAll);

describe('AgentAccountsPanel for a custom page agent', () => {
  test('lists each account and its revoke control', () => {
    const root = mount(<AgentAccountsPanel scope={{ kind: 'agent_page', pageId: 'custom' }} />);
    assert({
      given: 'two active accounts',
      should: 'show both names, both revoke controls, and the account site',
      actual: [
        root.textContent?.includes('Stripe (test mode)') && root.textContent?.includes('Linear'),
        Array.from(root.querySelectorAll('button')).filter((button) => button.textContent === 'Revoke').length,
        root.textContent?.includes('api.linear.app'),
      ],
      expected: [true, 2, true],
    });
  });

  test('an account whose credential is unusable reads Not ready, and the others do not', () => {
    const root = mount(<AgentAccountsPanel scope={{ kind: 'agent_page', pageId: 'custom' }} />);
    assert({
      given: 'an active account with an unusable credential',
      should: 'show "Not ready — add it again" once, beside that account',
      actual: Array.from(root.querySelectorAll('*')).filter((el) => el.textContent === 'Not ready — add it again').length,
      expected: 1,
    });
  });

  test('adding an account opens the form in a dialog', () => {
    const root = mount(<AgentAccountsPanel scope={{ kind: 'agent_page', pageId: 'custom' }} />);
    const addButton = Array.from(root.querySelectorAll('button')).find((button) => button.textContent?.trim() === 'Add account');
    if (!addButton) throw new Error('Missing Add account control');
    const inlineKey = root.querySelector('input[type="password"]');
    click(addButton);
    const dialog = document.querySelector('[role="dialog"]');
    assert({
      given: 'the custom agent’s Add account control',
      should: 'open a dialog with the add form',
      actual: [
        inlineKey,
        dialog?.textContent?.includes('Add an account'),
        Boolean(dialog?.querySelector('input[type="password"]')),
      ],
      expected: [null, true, true],
    });
  });
});
