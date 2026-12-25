// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, it, expect } from 'vitest';
import type { UIMessage } from 'ai';
import type { RenderedMessage } from '@/imago/retained/lib/ai/streams/selectRenderedMessages';
import { planRetry } from '@/imago/retained/lib/ai/streams/planRetry';

const msg = (id: string, role: UIMessage['role']): UIMessage => ({ id, role, parts: [] });
const confirmed = (id: string, role: UIMessage['role']): RenderedMessage => ({
  message: msg(id, role),
  mode: 'confirmed',
});
const optimistic = (id: string, role: UIMessage['role']): RenderedMessage => ({
  message: msg(id, role),
  mode: 'optimistic',
});
const streaming = (id: string): RenderedMessage => ({
  message: msg(id, 'assistant'),
  mode: 'streaming',
});

describe('planRetry', () => {
  it('given a completed reply after the last user message, names the last user message', () => {
    const rendered = [confirmed('u1', 'user'), confirmed('a1', 'assistant'), confirmed('a2', 'assistant')];
    expect(planRetry(rendered)).toEqual({ lastUserMessage: msg('u1', 'user') });
  });

  it('given no reply yet after the last user message, still names it', () => {
    const rendered = [confirmed('a1', 'assistant'), confirmed('u1', 'user')];
    expect(planRetry(rendered)).toEqual({ lastUserMessage: msg('u1', 'user') });
  });

  it('given an optimistic send as the last user turn, names it as the last user message', () => {
    const rendered = [confirmed('u1', 'user'), confirmed('a1', 'assistant'), optimistic('u2', 'user')];
    expect(planRetry(rendered).lastUserMessage).toEqual(msg('u2', 'user'));
  });

  it('given a live stream anywhere in the rendered list, names no user message', () => {
    const rendered = [confirmed('u1', 'user'), confirmed('a1', 'assistant'), streaming('a2')];
    expect(planRetry(rendered)).toEqual({ lastUserMessage: undefined });
  });

  it('given an empty rendered list, names no user message', () => {
    expect(planRetry([])).toEqual({ lastUserMessage: undefined });
  });
});
