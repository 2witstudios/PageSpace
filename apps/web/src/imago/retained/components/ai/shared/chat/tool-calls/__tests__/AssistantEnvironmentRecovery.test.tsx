// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssistantEnvironmentRecovery } from '@/imago/retained/components/ai/shared/chat/tool-calls/AssistantEnvironmentRecovery';

const post = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/auth-fetch', () => ({
  post,
  ApiRequestError: class extends Error {},
}));

beforeEach(() => post.mockReset());
afterEach(cleanup);

describe('assistant environment recovery', () => {
  it.each([
    { operation: 'git', instruction: 'Retry the Git request in this chat.' },
    { operation: 'copy', instruction: 'Retry the file copy in this chat.' },
    { operation: 'worker', instruction: 'Ask the assistant to retry starting the worker.' },
  ] as const)('prepares Home for the current chat after $operation fails', async ({ operation, instruction }) => {
    post.mockResolvedValue({ session: { workspaceId: 'home-workspace' } });
    render(<AssistantEnvironmentRecovery recovery={{ kind: 'conversation', conversationId: 'caller' }} operation={operation} />);
    fireEvent.click(screen.getByRole('button', { name: 'Use Home for this session' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/api/agent-workspaces', {
      firstThing: 'claim', conversationId: 'caller', useHomeForSession: true,
    }));
    expect(await screen.findByRole('status')).toHaveTextContent(instruction);
  });

  it('prepares a separately addressable worker workspace without claiming the caller', async () => {
    post.mockResolvedValue({ session: { workspaceId: 'worker-workspace-id', name: 'Reports' } });
    render(<AssistantEnvironmentRecovery operation="worker" recovery={{
      kind: 'worker_workspace', driveId: 'home-drive', agentPageId: 'imago', name: 'Reports',
    }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Use Home for the worker workspace' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/api/agent-workspaces', {
      driveId: 'home-drive', agentPageId: 'imago', name: 'Reports', useHomeForSession: true,
    }));
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent('Ask the assistant to retry the worker in Reports.');
    expect(status).toHaveTextContent('worker-workspace-id');
    expect(post).toHaveBeenCalledTimes(1);
  });
});
