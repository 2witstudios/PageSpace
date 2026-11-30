import { describe, it } from 'vitest';
import { assert } from './riteway';
import { isSessionAgentFor, sessionAgentOf } from '../session-agent';

describe('isSessionAgentFor', () => {
  it('matches only the agent page it names, or only the global assistant', () => {
    const pageA = sessionAgentOf('page_a');
    const global = sessionAgentOf(null);
    assert({
      given: 'a sign-in bound to agent page A and one bound to the global assistant',
      should: 'match A only for A, and the global assistant only for no agent page',
      actual: [isSessionAgentFor({ agent: pageA, agentPageId: 'page_a' }), isSessionAgentFor({ agent: pageA, agentPageId: 'page_b' }), isSessionAgentFor({ agent: pageA, agentPageId: null }), isSessionAgentFor({ agent: global, agentPageId: null }), isSessionAgentFor({ agent: global, agentPageId: 'page_a' })],
      expected: [true, false, false, true, false],
    });
  });

  it('never reads a missing or malformed binding as the global assistant or as any agent', () => {
    const unbound = [undefined, null, {}, { kind: 'agent' }, { kind: 'global', agentPageId: 'page_a' }, { kind: 'agent', agentPageId: 'page_a', extra: 1 }];
    assert({
      given: 'bindings that are missing or malformed',
      should: 'match no run, with or without an agent page',
      actual: unbound.flatMap((agent) => [isSessionAgentFor({ agent, agentPageId: null }), isSessionAgentFor({ agent, agentPageId: 'page_a' })]),
      expected: unbound.flatMap(() => [false, false]),
    });
  });
});
