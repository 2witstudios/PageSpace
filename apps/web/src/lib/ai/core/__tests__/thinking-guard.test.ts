import { describe, it, expect } from 'vitest';
import type { ModelMessage } from 'ai';
import { checksThinkingPrefix, createThinkingGuard } from '../thinking-guard';

const MODEL = 'claude-opus-5-5';
const signed = (signature: string) => ({ type: 'reasoning' as const, text: '', providerOptions: { anthropic: { signature } } });
const user = (content: string): ModelMessage => ({ role: 'user', content });

describe('checksThinkingPrefix', () => {
  it('names the Claude models that check it, on both kinds of id', () => {
    const ids = [
      'claude-opus-5-5', 'claude-haiku-5-5', 'claude-fable-5-1', 'claude-opus-5-6', 'claude-opus-6',
      'anthropic/claude-opus-5.5', 'anthropic/claude-fable-5.2',
    ];
    expect(ids.filter((id) => !checksThinkingPrefix(id))).toEqual([]);
  });

  it('leaves out older Claude models and every other vendor', () => {
    const ids = [
      'claude-opus-5', 'claude-fable-5', 'claude-opus-4-8', 'claude-haiku-4-5', 'claude-3-opus',
      'anthropic/claude-sonnet-5', 'anthropic/claude-opus-4.1', 'google/gemini-3.7-flash', 'openai/gpt-6.2-sol',
    ];
    expect(ids.filter(checksThinkingPrefix)).toEqual([]);
  });
});

describe('createThinkingGuard', () => {
  it('drops thinking it did not see being written', () => {
    const guard = createThinkingGuard();
    const text = { type: 'text' as const, text: 'hello' };
    expect(guard([user('a'), { role: 'assistant', content: [signed('s'), text] }], MODEL)).toEqual([
      user('a'),
      { role: 'assistant', content: [text] },
    ]);
  });

  it('drops a message left empty, which providers refuse', () => {
    const guard = createThinkingGuard();
    expect(guard([user('a'), { role: 'assistant', content: [signed('s')] }, user('b')], MODEL)).toEqual([user('a'), user('b')]);
  });

  it('never puts dropped thinking back, even when the old context returns', () => {
    const guard = createThinkingGuard();
    const reply: ModelMessage = { role: 'assistant', content: [signed('s'), { type: 'text', text: 'hello' }] };
    guard([user('a')], MODEL);
    guard([user('changed'), reply], MODEL);
    expect(JSON.stringify(guard([user('a'), reply], MODEL))).not.toContain('signature');
  });

  it('ignores cache breakpoints moving, and does not touch its input', () => {
    const guard = createThinkingGuard();
    const marked: ModelMessage = { ...user('a'), providerOptions: { openrouter: { cacheControl: { type: 'ephemeral' } } } };
    guard([marked], MODEL);
    const next: ModelMessage[] = [user('a'), { role: 'assistant', content: [signed('s'), { type: 'text', text: 'hello' }] }];
    expect(guard(next, MODEL)).toBe(next);
  });
});
