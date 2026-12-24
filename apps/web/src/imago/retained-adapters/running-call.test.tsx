// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { assert } from 'riteway/vitest';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import type { VoiceTarget } from '@/lib/ai/realtime/voice-target';
import { Shown } from '@/imago/ui/frame/pane/shown';
import { CallBarElsewhere, CallBarInChat } from './running-call';

const session = vi.hoisted(() => ({ state: {} as Record<string, unknown>, stop: vi.fn(), setMuted: vi.fn() }));
vi.mock('@/contexts/VoiceSessionContext', () => ({
  useVoiceSession: () => session.state,
  useVoiceSessionControls: () => ({ stop: session.stop, setMuted: session.setMuted }),
}));
const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const idle = {
  status: 'idle', error: undefined, failure: undefined, attached: false, target: null,
  userSpeaking: false, transcript: [], activeTools: [], localStream: null, muted: false,
};
const target: VoiceTarget = { conversationId: 'c 1', type: 'page', contextId: 'a1', agentPageId: 'a1' };
const live = { ...idle, status: 'connected', attached: true, target };

const elsewhere = () => screen.queryByRole('region', { name: 'Voice call' });
const chat = (conversationId = 'c 1') => <CallBarInChat conversationId={conversationId} assistantName="Research" />;

beforeEach(() => {
  session.state = { ...live };
  vi.clearAllMocks();
});
afterEach(cleanup);

describe('CallBarElsewhere', () => {
  test('no call', () => {
    session.state = { ...idle };
    render(<CallBarElsewhere />);
    assert({ given: 'no running call', should: 'show nothing', actual: elsewhere(), expected: null });
  });

  test('on the chat the call is in, then away from it', () => {
    const view = render(<><CallBarElsewhere />{chat()}</>);
    const onTheChat = elsewhere();
    view.rerender(<CallBarElsewhere />);

    assert({
      given: 'a running call while its chat is open, and after leaving it',
      should: 'stay away from the chat, then name the agent and link to that conversation',
      actual: [
        onTheChat,
        elsewhere()?.textContent?.includes('Talking to Research'),
        screen.getByRole('link', { name: 'Back to call' }).getAttribute('href'),
      ],
      expected: [null, true, '/p/a1?conversationId=c%201'],
    });
  });

  test('another conversation is open', () => {
    render(<><CallBarElsewhere />{chat('c2')}</>);
    assert({
      given: 'a chat on screen that the call is not in',
      should: 'show the one bar, outside that chat',
      actual: [elsewhere() !== null, screen.getAllByTestId('voice-call-bar').length],
      expected: [true, 1],
    });
  });

  test('the chat is mounted but cannot be seen', () => {
    const view = render(<><CallBarElsewhere /><Shown when={false}><Shown when>{chat()}</Shown></Shown></>);
    const closed = elsewhere() !== null;
    view.rerender(<><CallBarElsewhere /><Shown when><Shown when>{chat()}</Shown></Shown></>);
    assert({
      given: 'the call\'s chat in a closed pane, then opened',
      should: 'show the bar while the pane is closed only',
      actual: [closed, elsewhere()],
      expected: [true, null],
    });
  });

  test('mute and hang up', () => {
    render(<CallBarElsewhere />);
    fireEvent.click(screen.getByRole('button', { name: 'Mute microphone' }));
    fireEvent.click(screen.getByRole('button', { name: 'End voice call' }));
    assert({
      given: 'a call on another screen',
      should: 'mute it and end it from here',
      actual: [session.setMuted.mock.calls, session.stop.mock.calls.length],
      expected: [[[true]], 1],
    });
  });

  test('a call that fails', () => {
    session.state = { ...idle, status: 'error', error: 'Microphone access was refused.', failure: 'mic-denied' };
    const view = render(<CallBarElsewhere />);
    act(() => view.rerender(<CallBarElsewhere />));
    assert({
      given: 'the session failed, on any screen',
      should: "say the session's own sentence once and show no bar",
      actual: [toast.error.mock.calls, elsewhere()],
      expected: [[['Microphone access was refused.']], null],
    });
  });
});
