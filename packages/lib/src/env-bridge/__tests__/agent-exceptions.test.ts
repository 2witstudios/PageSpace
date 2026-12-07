/**
 * LEN-13 — per-agent exceptions, stored per computer. An exception can only
 * LOWER what the computer allows: No access, or Ask me on a Full access
 * computer. Full access is never offered as an exception; none by default.
 */
import { describe, expect, it } from 'vitest';
import { AGENT_EXCEPTION_LEVELS, agentExceptionFor, agentExceptionsSchema, askMeApplies, parseAgentExceptions } from '../agent-exceptions';

const GLOBAL = { agent: 'global', level: 'no_access' } as const;
const PAGE = { agent: 'page', pageId: 'page_1', level: 'ask_me' } as const;

describe('the closed set of exception levels', () => {
  it('offers No access and Ask me, and never Full access', () => {
    expect([...AGENT_EXCEPTION_LEVELS]).toEqual(['no_access', 'ask_me']);
  });
});

describe('agentExceptionsSchema — stored per computer and per agent', () => {
  it('accepts the global assistant and custom agent pages, each at most once', () => {
    expect(parseAgentExceptions([])).toEqual([]);
    expect(parseAgentExceptions([GLOBAL, PAGE])).toEqual([GLOBAL, PAGE]);
    expect(agentExceptionsSchema.safeParse([GLOBAL, { ...PAGE, pageId: 'page_1' }]).success).toBe(true);
  });

  it.each([
    ['Full access offered as an exception', [{ agent: 'global', level: 'full_access' }]],
    ['a level outside the set', [{ agent: 'global', level: 'owner' }]],
    ['the same agent twice', [GLOBAL, { agent: 'global', level: 'ask_me' }]],
    ['a page exception without a page id', [{ agent: 'page', level: 'no_access' }]],
    ['an empty page id', [{ agent: 'page', pageId: '', level: 'no_access' }]],
    ['an agent outside the set', [{ agent: 'team', level: 'no_access' }]],
    ['an unknown field', [{ ...GLOBAL, isAdmin: true }]],
    ['not a list', { agent: 'global' }],
  ])('refuses %s', (_label, input) => {
    expect(parseAgentExceptions(input)).toBeNull();
  });
});

describe('agentExceptionFor — which exception applies to a request', () => {
  const exceptions = parseAgentExceptions([GLOBAL, PAGE]);

  it('treats a request with no agent page as the global assistant', () => {
    expect(agentExceptionFor(exceptions, null)).toEqual({ level: 'no_access' });
    expect(agentExceptionFor(exceptions, 'page_1')).toEqual({ level: 'ask_me' });
    expect(agentExceptionFor(exceptions, 'page_2')).toBeNull();
  });

  it('a computer with no exceptions restricts nobody', () => {
    expect(agentExceptionFor([], null)).toBeNull();
    expect(agentExceptionFor(null, 'page_1')).toBeNull();
  });

  it('Ask me as an exception only applies while the computer is at Full access', () => {
    expect(askMeApplies('ask_me', 'full_access')).toBe(true);
    expect(askMeApplies('ask_me', 'ask_me')).toBe(false);
    expect(askMeApplies('ask_me', 'files_only')).toBe(false);
    expect(askMeApplies('no_access', 'full_access')).toBe(false);
  });
});
