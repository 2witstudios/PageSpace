// @vitest-environment jsdom
import '@/retained/test/setup';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { UIMessage } from 'ai';
import { expect, it, vi } from 'vitest';
import { useAnswerAskUser } from '@/retained/lib/ai/shared/hooks/useAnswerAskUser';
import { useChatSession } from '@/retained/lib/ai/shared/hooks/useChatSession';
import { ADMISSION_ENVELOPE_CONTENT_TYPE, STREAM_MODE_DETACHED } from '@/retained/lib/ai/core/detached-stream-mode';
import { AskUserAnswerProvider } from '../ask-user/AskUserAnswerContext';
import { EnvApprovalCard } from './EnvApprovalCard';

const { fetchWithAuth, openStreamSession } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  openStreamSession: vi.fn(),
}));
vi.mock('@/retained/lib/auth/auth-fetch', () => ({ fetchWithAuth }));
vi.mock('@/retained/lib/ai/streams/streamSessionRegistry', () => ({ openStreamSession }));

const approval = {
  type: 'tool-request_env_approval',
  toolCallId: 'approval-call',
  state: 'input-available',
  input: { challengeId: 'challenge-1', envId: 'alternate-local', command: 'model paraphrase' },
} as const;
const history: UIMessage[] = [{
  id: 'paused-home-message',
  role: 'assistant',
  parts: [{
    type: 'tool-readFile',
    toolCallId: 'bash-call',
    state: 'output-available',
    input: { environmentId: 'alternate-local', path: '/frozen/project/read.txt' },
    output: { success: false, reason: 'local_approval_required', challengeId: 'challenge-1' },
  }, approval],
}];

function HomeConversation() {
  const chat = useChatSession({
    api: '/api/ai/chat',
    channelId: 'imago-page',
    conversationId: 'home-conversation',
    triggeredBy: { userId: 'owner', displayName: 'Owner' },
    getBaseMessages: () => history,
  });
  const answering = useAnswerAskUser({
    conversationId: 'home-conversation',
    renderedMessages: [{ message: history[0], mode: 'confirmed' }],
    isConversationBusy: false,
    addToolResult: chat.addToolResult,
    wrapSend: (send) => send(),
    releasePendingSend: () => {},
    buildBody: () => ({ chatId: 'imago-page', conversationId: 'home-conversation' }),
  });
  return (
    <AskUserAnswerProvider value={answering}>
      <EnvApprovalCard part={approval} />
    </AskUserAnswerProvider>
  );
}

it.each([
  { outcome: 'allowed', read: { found: true, contentB64: 'cHJpdmF0ZSBmaWxl', truncated: false } },
  { outcome: 'allowed', read: { found: false } },
  { outcome: 'denied', read: undefined },
] as const)('resumes Home after an alternate local read approval is $outcome with result $read', async ({ outcome, read }) => {
  vi.clearAllMocks();
  let visible = true;
  const answer = { challengeId: 'challenge-1', outcome };
  const approvalPath = '/api/env-bridge/approvals/challenge-1?envId=alternate-local';
  fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === approvalPath && init?.method !== 'POST') {
      return Response.json({
        challengeId: 'challenge-1',
        envId: 'alternate-local',
        principal: { userId: 'owner', sessionId: 'session', conversationId: 'home-conversation' },
        expiresAt: Date.now() + 30_000,
        request: { op: 'fs_read', args: [], cwd: '/frozen/project', paths: ['/frozen/project/read.txt'], env: {}, timeoutMs: 1000, maxBytes: 1024, clamped: false },
        // The machine's word for what an approval covers, and the computer's level (LEN-3, LEN-7).
        coverage: 'folder',
        accessLevel: 'ask_me',
        effectiveAccessLevel: null,
      });
    }
    if (url === approvalPath) {
      return visible ? Response.json({ ...answer, scope: 'once', read }) : Response.json(answer, { status: 403 });
    }
    if (url === '/api/ai/chat') {
      return Response.json({
        mode: STREAM_MODE_DETACHED, messageId: 'continued-message', conversationId: 'home-conversation',
        channelId: 'imago-page', streamId: 'continued-stream', startedAt: new Date().toISOString(),
      }, { headers: { 'content-type': ADMISSION_ENVELOPE_CONTENT_TYPE } });
    }
    throw new Error(`Unexpected request ${url}`);
  });

  render(<HomeConversation />);
  // LEN-3: the main view is the files and the folder; the identifiers are behind Details; the level is named.
  const summary = await screen.findByTestId('env-approval-summary');
  expect(summary.textContent?.replace(/\s+/g, ' ').trim()).toBe('Your assistant wants to read 1 file in /frozen/project on this computer.');
  expect(screen.getByTestId('env-approval-coverage').textContent).toBe('Allowing also covers file operations in this folder, for as long as you choose below.');
  expect(screen.getByTestId('env-approval-level').textContent).toBe('Ask me');
  const frozen = screen.getByTestId('env-approval-request');
  expect(frozen.textContent).toContain('/frozen/project/read.txt');
  expect(frozen.textContent).not.toContain('model paraphrase');
  expect(document.body.textContent).not.toMatch(/passkey/i);
  visible = outcome === 'allowed';
  // The dropdown defaults to this chat (LEN-3); the owner picks "just this once".
  expect((screen.getByLabelText('Remember for') as HTMLSelectElement).value).toBe('chat');
  fireEvent.change(screen.getByLabelText('Remember for'), { target: { value: 'once' } });
  fireEvent.click(screen.getByRole('button', { name: /allow/i }));
  await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(3));
  const [, [allowPath, allowInit], [resumePath, resumeInit]] = fetchWithAuth.mock.calls;
  expect(allowPath).toBe(approvalPath);
  // LEN-1: one click, the decision and the scope — no proof rides it.
  expect(JSON.parse(String(allowInit.body))).toEqual({ decision: 'allow', scope: 'once' });
  expect(resumePath).toBe('/api/ai/chat');
  const resume = JSON.parse(String(resumeInit.body));
  expect(resume.conversationId).toBe('home-conversation');
  expect(resume.turn).toEqual({
    kind: 'tool_answer', assistantMessageId: 'paused-home-message',
    results: [{ toolCallId: 'approval-call', output: outcome === 'allowed' ? { ...answer, scope: 'once', read } : answer }],
  });
  expect(resume).not.toHaveProperty('environmentId');
  expect(resume).not.toHaveProperty('workspaceId');
});
