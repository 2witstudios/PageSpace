// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { UIMessage } from 'ai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAnswerAskUser } from '@/imago/retained/lib/ai/shared/hooks/useAnswerAskUser';
import { useChatSession } from '@/imago/retained/lib/ai/shared/hooks/useChatSession';
import { ADMISSION_ENVELOPE_CONTENT_TYPE, STREAM_MODE_DETACHED } from '@/lib/ai/core/detached-stream-mode';
import { AskUserAnswerProvider } from '../ask-user/AskUserAnswerContext';
import { ToolCallRenderer } from '../tool-calls/ToolCallRenderer';

const { fetchWithAuth } = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/lib/ai/streams/streamSessionRegistry', () => ({ openStreamSession: vi.fn() }));
vi.mock('@/lib/auth/auth-fetch', () => ({ fetchWithAuth }));

const view = { title: 'Create a cloud environment?', name: 'staging', driveId: 'd1', driveName: 'Acme', consequence: 'It counts toward the plan.', blocked: null as string | null };
const pending = { type: 'tool-create_environment', toolCallId: 'call-1', state: 'input-available' as const, input: { name: 'what the model wrote' } };
const allowed = { outcome: 'allowed', environment: { id: 'e1', label: 'staging', substrate: 'sprite', driveId: 'd1' }, message: 'Created.' };
const denied = { outcome: 'denied', message: 'The person pressed Deny.' };

const submitAnswers = vi.fn();
const posts = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => ({ url, body: JSON.parse(init.body) }));

function show(part: React.ComponentProps<typeof ToolCallRenderer>['part'], answerable = true) {
  render(
    <AskUserAnswerProvider value={{ conversationId: 'conv-1', answerableToolCallIds: new Set(answerable ? ['call-1'] : []), submitAnswers }}>
      <ToolCallRenderer part={part} />
    </AskUserAnswerProvider>,
  );
}

function serve(answer: () => Response, shown: Record<string, unknown> = { view }) {
  fetchWithAuth.mockImplementation(async (_url: string, init?: RequestInit) => (init?.method === 'POST' ? answer() : Response.json(shown)));
}

beforeEach(() => vi.clearAllMocks());

describe('the environment change card', () => {
  it('shows the name, the drive and the cost as the server states them, and sends nothing by itself', async () => {
    serve(() => Response.json({ outcome: allowed }));
    show(pending);
    expect(await screen.findByText('staging')).toBeInTheDocument();
    expect(screen.getByText('Acme')).toBeInTheDocument();
    expect(screen.getByText('It counts toward the plan.')).toBeInTheDocument();
    expect(screen.queryByText(/what the model wrote/)).toBeNull();
    expect(posts()).toEqual([]);
    expect(submitAnswers).not.toHaveBeenCalled();
  });

  it('Allow sends what was shown, then resumes the assistant with the recorded outcome', async () => {
    serve(() => Response.json({ outcome: allowed }));
    show(pending);
    fireEvent.click(await screen.findByRole('button', { name: 'Allow' }));
    await waitFor(() => expect(submitAnswers).toHaveBeenCalledWith('call-1', allowed, 'create_environment'));
    expect(posts()).toEqual([{ url: '/api/ai/environment-changes/call-1', body: { decision: 'allow', conversationId: 'conv-1', shown: { name: 'staging', driveId: 'd1' } } }]);
  });

  it('Deny says so and tells the assistant', async () => {
    serve(() => Response.json({ outcome: denied }));
    show(pending);
    fireEvent.click(await screen.findByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(submitAnswers).toHaveBeenCalledWith('call-1', denied, 'create_environment'));
    expect(posts()[0].body).toEqual({ decision: 'deny', conversationId: 'conv-1' });
  });

  it('given the click was not recorded, should say why, stay open and not resume', async () => {
    serve(() => Response.json({ error: 'Your answer is still being handled.' }, { status: 409 }));
    show(pending);
    fireEvent.click(await screen.findByRole('button', { name: 'Allow' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('still being handled');
    expect(screen.getByRole('button', { name: 'Allow' })).toBeEnabled();
    expect(submitAnswers).not.toHaveBeenCalled();
  });

  it('given a drive it cannot be made in, should offer no Allow', async () => {
    serve(() => Response.json({ outcome: denied }), { view: { ...view, driveName: null, blocked: 'You need to be an owner or admin.' } });
    show(pending);
    expect(await screen.findByText('You need to be an owner or admin.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Tell the assistant' })).toBeInTheDocument();
  });

  it('offers no buttons, and asks the server nothing, where the question cannot be answered', () => {
    show(pending, false);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText(/not answered/)).toBeInTheDocument();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it.each([
    [allowed, 'Allowed: staging'],
    [denied, 'Denied'],
    [{ outcome: 'refused', reason: 'env_limit_reached', message: 'Environment limit reached for this plan. Nothing was created.' }, 'Environment limit reached for this plan. Nothing was created.'],
  ])('shows the recorded outcome %j', (output, text) => {
    show({ ...pending, state: 'output-available', output });
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('resuming after the server recorded the outcome', () => {
  it('resumes once even when the recorded message arrives before the answer to the click', async () => {
    const message = (part: Record<string, unknown>) => [{ id: 'm1', role: 'assistant', parts: [part] }] as unknown as UIMessage[];
    let history = message(pending);
    let deliver = () => {};

    function Conversation() {
      const [, redraw] = React.useReducer((n: number) => n + 1, 0);
      deliver = () => {
        history = message({ ...pending, state: 'output-available', output: allowed });
        redraw();
      };
      const chat = useChatSession({
        api: '/api/ai/chat', channelId: 'imago-page', conversationId: 'conv-1', triggeredBy: { userId: 'u1', displayName: 'U' }, getBaseMessages: () => history,
      });
      const answering = useAnswerAskUser({
        conversationId: 'conv-1',
        renderedMessages: [{ message: history[0], mode: 'confirmed' }],
        isConversationBusy: false,
        addToolResult: chat.addToolResult,
        wrapSend: (send) => send(),
        releasePendingSend: () => {},
        buildBody: () => ({ chatId: 'imago-page', conversationId: 'conv-1' }),
      });
      return (
        <AskUserAnswerProvider value={answering}>
          <ToolCallRenderer part={history[0].parts[0] as React.ComponentProps<typeof ToolCallRenderer>['part']} />
        </AskUserAnswerProvider>
      );
    }

    const resumes: unknown[] = [];
    fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/ai/chat') {
        resumes.push(JSON.parse(String(init?.body)));
        return Response.json({ mode: STREAM_MODE_DETACHED, messageId: 'm2', conversationId: 'conv-1', channelId: 'imago-page', streamId: 's1', startedAt: new Date().toISOString() }, { headers: { 'content-type': ADMISSION_ENVELOPE_CONTENT_TYPE } });
      }
      if (init?.method !== 'POST') return Response.json({ view });
      act(() => deliver());
      return Response.json({ outcome: allowed });
    });

    render(<Conversation />);
    fireEvent.click(await screen.findByRole('button', { name: 'Allow' }));
    await waitFor(() => expect(resumes).toHaveLength(1));
    expect(JSON.stringify(resumes[0])).toContain('call-1');
    expect(screen.getByText('Allowed: staging')).toBeInTheDocument();
  });
});
