// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import useSWR from 'swr';
import { mount, unmountAll } from '@/imago/ui/test-support/dom';
import { ImagoAccounts } from './imago-accounts';

vi.mock('swr', () => ({ default: vi.fn() }));
afterEach(unmountAll);

describe('Imago Accounts', () => {
  it('loads the selected page’s inventory and offers the native management link', () => {
    vi.mocked(useSWR).mockReturnValue({
      data: {
        configured: true,
        accounts: [
          { id: 'user', ownerKind: 'user', name: 'Personal weather', allowedOrigins: ['https://weather.example:443'] },
          { id: 'page', ownerKind: 'agent_page', name: 'Legacy calendar', allowedOrigins: ['https://calendar.example:443'] },
        ],
      },
      error: undefined,
      isLoading: false,
      isValidating: false,
      mutate: vi.fn(),
    });
    const root = mount(<ImagoAccounts pageId="built in" />);
    expect(useSWR).toHaveBeenCalledWith('/api/agents/built%20in/accounts/available', expect.any(Function));
    expect(root.textContent).toContain('Personal weather');
    expect(root.textContent).toContain('Legacy calendar');
    expect(root.textContent).toContain('Owned by this page');
    expect(root.textContent).toContain('weather.example');
    expect(root.querySelector('button, input, form')).toBeNull();

    const link = root.querySelector('a');
    expect(link?.textContent?.trim()).toBe('Manage credentials');
    expect(link?.getAttribute('href')).toBe('/account/agent-accounts');
    link?.focus();
    expect(document.activeElement).toBe(link);
  });

  it.each([
    [{ isLoading: true }, 'Loading credentials…', 'status'],
    [{ data: { configured: true, accounts: [] } }, 'No credentials available to Imago yet.', null],
    [{ data: { configured: false, accounts: [] } }, 'Agent accounts are unavailable on this deployment.', null],
    [{ error: new Error('You don’t have access to these credentials.') }, 'You don’t have access to these credentials.', 'alert'],
  ] as const)('shows the inventory state %#', (state, message, role) => {
    vi.mocked(useSWR).mockReturnValue({ data: undefined, error: undefined, isLoading: false, isValidating: false, mutate: vi.fn(), ...state });
    const root = mount(<ImagoAccounts pageId="imago" />);
    expect(root.textContent).toContain(message);
    if (role) expect(root.querySelector(`[role="${role}"]`)?.textContent).toBe(message);
  });
});
