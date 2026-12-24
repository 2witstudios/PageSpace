// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@/imago/retained/hooks/page-agents', () => ({ usePageAgents: () => ({ agentsByDrive: [], isLoading: false, toAgentInfo: vi.fn() }) }));
vi.mock('@/imago/ui/metal/agent-orb/agent-orb', () => ({ AgentOrb: () => null }));
vi.mock('@/imago/ui/chat/use-chat-data/use-chat-data', () => ({ useImagoPageId: () => 'imago-page' }));

const { AISelector } = await import('./AISelector');

const RESEARCHER = { id: 'a1', title: 'Researcher' };
const IMAGO_PAGE = { id: 'imago-page', title: 'Imago' };

const openMenu = async (selected: typeof RESEARCHER | null, agents: (typeof RESEARCHER)[]) => {
  const onSelectAgent = vi.fn();
  render(
    <AISelector
      selectedAgent={selected === null ? null : { ...selected, driveId: 'd1', driveName: 'Home' }}
      onSelectAgent={onSelectAgent}
      agents={agents}
    />,
  );
  await userEvent.click(screen.getByRole('button'));
  return onSelectAgent;
};

describe('AISelector', () => {
  test('names the assistant Imago, and offers it where its page is not listed', async () => {
    const onSelectAgent = await openMenu(RESEARCHER, [RESEARCHER]);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Imago' }));
    expect(onSelectAgent).toHaveBeenCalledWith(null);
  });

  test('offers Imago once, as its page, where the list holds it', async () => {
    const onSelectAgent = await openMenu(RESEARCHER, [RESEARCHER, IMAGO_PAGE]);
    await userEvent.click(screen.getByRole('menuitem', { name: 'Imago' }));
    expect(onSelectAgent).toHaveBeenCalledWith(expect.objectContaining({ id: 'imago-page' }));
  });

  test('offers Imago once, as the active row, while the assistant is in use', async () => {
    await openMenu(null, [RESEARCHER, IMAGO_PAGE]);
    const rows = screen.getAllByRole('menuitem', { name: /^Imago/ });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveAttribute('aria-current', 'true');
  });
});
