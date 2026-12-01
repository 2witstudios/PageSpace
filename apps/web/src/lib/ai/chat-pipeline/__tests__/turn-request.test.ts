import { describe, it, expect, vi } from 'vitest';

// ask-user-resume.ts (where the legacy rule's `extractClientAskUserResults` lives) also holds
// the DB-backed merge; nothing here reaches it, but its imports must resolve without a database.
vi.mock('@pagespace/db/db', () => ({ db: {} }));

import { resolveTurnIntent } from '../turn-request';

// ============================================================================
// CHAT-2 — ONE schema for the chat turn body, two accepted shapes.
//
// A `POST /api/ai/chat` or `POST /api/ai/global/[id]/messages` body names the turn it
// wants either by the additive `turn` field (what a current client sends) or by the legacy
// `messages[]` array (old tabs, imago's agent-turn, the internal agent-dispatch hop). Both
// normalise to the same `TurnIntent`, so the strategies read the intent and never the array.
// ============================================================================

const userMessage = (id = 'u1', text = 'hello') => ({
  id,
  role: 'user' as const,
  parts: [{ type: 'text', text }],
});

const pausedAssistant = (id = 'a1') => ({
  id,
  role: 'assistant' as const,
  parts: [
    { type: 'text', text: 'Which one?' },
    { type: 'tool-ask_user', toolCallId: 'call-1', state: 'output-available', input: { q: 'x' }, output: { answer: 'B' } },
    { type: 'tool-ask_user', toolCallId: 'call-2', state: 'input-available', input: { q: 'y' } },
  ],
});

describe('resolveTurnIntent — the `turn` field', () => {
  it('given a user_message turn, should resolve that message', () => {
    const resolved = resolveTurnIntent({ turn: { kind: 'user_message', message: userMessage('u9', 'hi') } });

    expect(resolved).toEqual({
      ok: true,
      source: 'turn',
      intent: { kind: 'user_message', message: userMessage('u9', 'hi') },
    });
  });

  it('given a user_message turn that leaves the message to messages[], should resolve the one message the body carries', () => {
    // What the client sends: the message travels ONCE, in the array an old server pod also reads,
    // so an attachment-heavy message is not serialized twice into the body.
    const resolved = resolveTurnIntent({ turn: { kind: 'user_message' }, messages: [userMessage('u9', 'hi')] });

    expect(resolved).toEqual({
      ok: true,
      source: 'turn',
      intent: { kind: 'user_message', message: userMessage('u9', 'hi') },
    });
  });

  it.each([
    ['no messages at all', {}],
    ['an assistant message', { messages: [pausedAssistant()] }],
    ['an empty array', { messages: [] }],
  ])('given a message-less user_message turn with %s, should refuse it', (_label, rest) => {
    expect(resolveTurnIntent({ turn: { kind: 'user_message' }, ...rest }).ok).toBe(false);
  });

  it('given a tool_answer turn, should resolve the paused message id and the answers', () => {
    const resolved = resolveTurnIntent({
      turn: { kind: 'tool_answer', assistantMessageId: 'a1', results: [{ toolCallId: 'call-1', output: { answer: 'B' } }] },
    });

    expect(resolved).toEqual({
      ok: true,
      source: 'turn',
      intent: { kind: 'tool_answer', assistantMessageId: 'a1', results: [{ toolCallId: 'call-1', output: { answer: 'B' } }] },
    });
  });

  it('given a regenerate turn, should resolve the user message to regenerate from', () => {
    expect(resolveTurnIntent({ turn: { kind: 'regenerate', userMessageId: 'u1' } })).toEqual({
      ok: true,
      source: 'turn',
      intent: { kind: 'regenerate', userMessageId: 'u1' },
    });
  });

  it('given both `turn` and the deploy-window `messages`, should take the intent from `turn`', () => {
    const resolved = resolveTurnIntent({
      turn: { kind: 'regenerate', userMessageId: 'u1' },
      // What a new client also sends so an old server pod accepts the request.
      messages: [userMessage('u1')],
    });

    expect(resolved).toMatchObject({ ok: true, source: 'turn', intent: { kind: 'regenerate', userMessageId: 'u1' } });
  });

  it.each([
    ['an unknown kind', { kind: 'compact' }],
    ['a user_message whose message is not a user message', { kind: 'user_message', message: pausedAssistant() }],
    ['a user_message with no parts', { kind: 'user_message', message: { id: 'u1', role: 'user' } }],
    ['a tool_answer with no results', { kind: 'tool_answer', assistantMessageId: 'a1', results: [] }],
    ['a tool_answer result with no output', { kind: 'tool_answer', assistantMessageId: 'a1', results: [{ toolCallId: 'c' }] }],
    ['a tool_answer with an unsafe message id', { kind: 'tool_answer', assistantMessageId: '../x', results: [{ toolCallId: 'c', output: 1 }] }],
    ['a regenerate with no user message id', { kind: 'regenerate' }],
    ['a regenerate with an empty user message id', { kind: 'regenerate', userMessageId: '' }],
    ['a turn that is not an object', 'user_message'],
  ])('given %s, should refuse it as an invalid turn', (_label, turn) => {
    const resolved = resolveTurnIntent({ turn, messages: [userMessage()] });

    expect(resolved.ok).toBe(false);
  });
});

describe('resolveTurnIntent — the legacy `messages[]` body (today\'s last-message rule)', () => {
  it('given a history whose last message is the user\'s, should resolve a user_message for it alone', () => {
    const resolved = resolveTurnIntent({
      messages: [userMessage('u0', 'earlier'), pausedAssistant('a0'), userMessage('u1', 'now')],
    });

    expect(resolved).toEqual({
      ok: true,
      source: 'legacy',
      intent: { kind: 'user_message', message: userMessage('u1', 'now') },
    });
  });

  it('given a single-message body (imago agent-turn, agent dispatch), should resolve that message', () => {
    expect(resolveTurnIntent({ messages: [userMessage('m1')] })).toMatchObject({
      ok: true,
      intent: { kind: 'user_message', message: { id: 'm1' } },
    });
  });

  it('given a last message that is an assistant carrying answers, should resolve a tool_answer through extractClientAskUserResults', () => {
    const resolved = resolveTurnIntent({ messages: [userMessage('u1'), pausedAssistant('a1')] });

    expect(resolved).toEqual({
      ok: true,
      source: 'legacy',
      intent: {
        kind: 'tool_answer',
        assistantMessageId: 'a1',
        // Only the answered part — the pending one carries no output.
        results: [{ toolCallId: 'call-1', output: { answer: 'B' } }],
      },
    });
  });

  it('given a trailing assistant with no answers, should still resolve a tool_answer (today the turn ran anyway)', () => {
    const resolved = resolveTurnIntent({
      messages: [{ id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'hi' }] }],
    });

    expect(resolved).toEqual({
      ok: true,
      source: 'legacy',
      intent: { kind: 'tool_answer', assistantMessageId: 'a1', results: [] },
    });
  });

  it('given a legacy user message with no id, should keep it (the strategy mints one)', () => {
    const resolved = resolveTurnIntent({ messages: [{ role: 'user', parts: [{ type: 'text', text: 'x' }] }] });

    expect(resolved).toMatchObject({ ok: true, intent: { kind: 'user_message', message: { role: 'user' } } });
  });

  it.each([
    ['no messages and no turn', {}],
    ['an empty messages array', { messages: [] }],
    ['messages that is not an array', { messages: 'hello' }],
    ['a last message with no role', { messages: [{ id: 'x', parts: [] }] }],
    ['a last message from the system', { messages: [{ id: 's', role: 'system', parts: [] }] }],
    ['a last message that is not an object', { messages: ['hello'] }],
    ['a trailing assistant with no id', { messages: [{ role: 'assistant', parts: [] }] }],
  ])('given %s, should refuse it as an invalid turn', (_label, body) => {
    const resolved = resolveTurnIntent(body);

    expect(resolved).toEqual({ ok: false, error: expect.any(String) });
  });

  it('given a body that is not an object, should refuse it', () => {
    expect(resolveTurnIntent(null).ok).toBe(false);
    expect(resolveTurnIntent([userMessage()]).ok).toBe(false);
  });
});

describe('resolveTurnIntent — cost does not follow history length', () => {
  it('given a 500-message legacy history, should read only the last message', () => {
    const history = Array.from({ length: 500 }, (_, i) => userMessage(`u${i}`));
    // A poisoned element anywhere but the end must not be inspected: the strategy never read
    // the rest of the array, and validating it would make a long conversation's body a liability.
    const poisoned = [{ role: 42 }, ...history];

    expect(resolveTurnIntent({ messages: poisoned })).toMatchObject({
      ok: true,
      intent: { kind: 'user_message', message: { id: 'u499' } },
    });
  });
});
