// @vitest-environment jsdom
import '@/test/imago-setup';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSummary, DriveWithAgents } from '@/hooks/page-agents/usePageAgents';

const { ownHome } = vi.hoisted(() => ({ ownHome: { id: 'home', name: 'Home', kind: 'HOME', isOwned: true, isTrashed: false } }));
vi.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ user: { id: 'user-1' } }) }));
vi.mock('@/imago/ui/chat/use-chat-data/use-chat-data', () => ({
  useImagoAgents: () => ({ agents: [{ key: 'imago', pageId: 'imago-page', title: 'My helper' }], isLoading: false }),
}));
vi.mock('@/imago/ui/chat/chat-agents/chat-agents', () => ({ imagoPageIdOf: () => 'imago-page' }));
vi.mock('@/hooks/drive-envs/useDriveEnvs', () => ({
  useDriveEnvs: () => ({ envs: [], isLoading: false, error: undefined, mutate: vi.fn() }), driveEnvsKey: () => 'envs',
}));
vi.mock('@/hooks/useDrive', () => ({
  useDriveStore: (select: (state: object) => unknown) => select({ isLoading: false, drives: [ownHome, { id: 'team', name: 'Team', kind: 'STANDARD', isOwned: true, isTrashed: false }] }),
}));

import { useSpawnSession } from '../useSpawnSession';

const agent = (id: string, title: string, driveId: string, isPrivate: boolean): AgentSummary => ({
  id, title, driveId, isPrivate, driveName: driveId, driveSlug: driveId, parentId: 'root', position: 0, aiProvider: 'p', aiModel: 'm',
  hasWelcomeMessage: false, hasSystemPrompt: false, createdAt: '2026-01-01', updatedAt: '2026-01-01', sandboxEnabled: true,
});
const drive = (driveId: string, agents: AgentSummary[]): DriveWithAgents => ({
  driveId, driveName: driveId, driveSlug: driveId, agentCount: agents.length, agents, sandboxEligible: true, localEnvsEnabled: false,
});
const directory = [
  drive('team', [agent('open', 'Researcher', 'team', false), agent('closed', 'Secret helper', 'team', true)]),
  drive('home', [agent('mine', 'Diary', 'home', true), agent('imago-page', 'My helper', 'home', false)]),
];

function Palette({ driveId }: { driveId: string }) {
  const { openSpawn, paletteElement } = useSpawnSession({ agentsByDrive: directory, isLoading: false });
  return <><button type="button" onClick={() => openSpawn(driveId, driveId)}>Open</button>{paletteElement}</>;
}

describe('the naming step of a new session', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['an agent of the drive', 'team', 'Researcher', 'Researcher'],
    ['a private agent of a shared drive', 'team', 'Secret helper', 'Agent'],
    ["a private agent in the person's own Home", 'home', 'Diary', 'Diary'],
    ["the person's own Imago", 'home', 'My helper', 'Imago'],
  ])('shows the name the session of %s gets when it is left blank', async (_what, driveId, row, label) => {
    const user = userEvent.setup();
    render(<Palette driveId={driveId} />);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    await user.click(await screen.findByRole('option', { name: row }));
    expect(await screen.findByRole('textbox', { name: 'Session name' })).toHaveAttribute('placeholder', label);
    expect(screen.getByText(`Leave blank to use "${label}"`)).toBeInTheDocument();
  });
});
