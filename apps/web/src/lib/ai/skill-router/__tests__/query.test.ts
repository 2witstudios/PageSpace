import { describe, it, expect } from 'vitest';
import type { UIMessage } from 'ai';
import { buildRouterQuery, ROUTER_QUERY_CHAR_BUDGET } from '../query';

const msg = (role: 'user' | 'assistant', text: string, id = Math.random().toString(36)): UIMessage => ({
  id,
  role,
  parts: [{ type: 'text', text }],
});

describe('buildRouterQuery', () => {
  it('returns the last user message on its own when there is no history', () => {
    expect(buildRouterQuery([msg('user', 'build me a landing page')])).toEqual({
      current: 'build me a landing page',
      text: 'build me a landing page',
    });
  });

  it('prepends up to three prior turns, oldest first, labelled by role', () => {
    const query = buildRouterQuery([
      msg('user', 'one'),
      msg('assistant', 'two'),
      msg('user', 'three'),
      msg('assistant', 'four'),
      msg('user', 'make it dark'),
    ]);
    expect(query?.current).toBe('make it dark');
    expect(query?.text).toBe('assistant: two\nuser: three\nassistant: four\nuser: make it dark');
  });

  it('returns null when the conversation has no user text to route on', () => {
    expect(buildRouterQuery([])).toBeNull();
    expect(buildRouterQuery([msg('assistant', 'hello')])).toBeNull();
    expect(buildRouterQuery([msg('user', '   ')])).toBeNull();
  });

  it('ignores non-text parts and trailing assistant messages', () => {
    const user: UIMessage = {
      id: 'u',
      role: 'user',
      parts: [
        { type: 'file', mediaType: 'image/png', url: 'data:x' },
        { type: 'text', text: 'what is in this picture' },
      ],
    };
    expect(buildRouterQuery([user, msg('assistant', 'a cat')])?.current).toBe('what is in this picture');
  });

  it('keeps the whole budget for the current message and clips history first', () => {
    const long = 'x'.repeat(ROUTER_QUERY_CHAR_BUDGET * 2);
    const query = buildRouterQuery([msg('user', 'earlier'), msg('user', long)]);
    expect(query?.text.length).toBeLessThanOrEqual(ROUTER_QUERY_CHAR_BUDGET);
    expect(query?.text.startsWith('xxx')).toBe(true);
  });

  it('clips each prior turn so one long reply cannot crowd out the rest', () => {
    const query = buildRouterQuery([
      msg('user', 'short question'),
      msg('assistant', 'y'.repeat(10_000)),
      msg('user', 'now do it'),
    ]);
    expect(query?.text).toContain('user: short question');
    expect(query?.text.endsWith('user: now do it')).toBe(true);
    expect(query!.text.length).toBeLessThanOrEqual(ROUTER_QUERY_CHAR_BUDGET);
  });
});
