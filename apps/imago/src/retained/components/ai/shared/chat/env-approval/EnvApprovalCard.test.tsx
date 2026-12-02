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

const { fetchWithAuth, startAuthentication, openStreamSession } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  startAuthentication: vi.fn(),
  openStreamSession: vi.fn(),
}));
vi.mock('@/retained/lib/auth/auth-fetch', () => ({ fetchWithAuth }));
vi.mock('@simplewebauthn/browser', () => ({ startAuthentication }));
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
const assertion = { authenticatorData: 'YXV0aA', clientDataJSON: 'Y2xpZW50', signature: 'c2ln' };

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
  startAuthentication.mockResolvedValue({ id: 'pinned-passkey', response: assertion });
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
        webauthn: {
          available: true, rpId: 'pagespace.test',
          challenges: { once: 'b25jZQ', session: 'c2Vzc2lvbg', '30d': 'MzBk', until_revoked: 'cmV2b2tl' },
          allowCredentials: [{ id: 'pinned-passkey', type: 'public-key' }],
        },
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
  const frozen = await screen.findByTestId('env-approval-request');
  expect(frozen.textContent).toContain('/frozen/project/read.txt');
  expect(frozen.textContent).not.toContain('model paraphrase');
  visible = outcome === 'allowed';
  fireEvent.change(screen.getByLabelText('Remember for'), { target: { value: 'once' } });
  fireEvent.click(screen.getByRole('button', { name: /allow/i }));
  await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledTimes(3));
  expect(startAuthentication).toHaveBeenCalledWith({ optionsJSON: expect.objectContaining({ challenge: 'b25jZQ' }) });
  const [, [allowPath, allowInit], [resumePath, resumeInit]] = fetchWithAuth.mock.calls;
  expect(allowPath).toBe(approvalPath);
  expect(JSON.parse(String(allowInit.body))).toEqual({
    decision: 'allow', scope: 'once', assertion: { credentialId: 'pinned-passkey', ...assertion },
  });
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
