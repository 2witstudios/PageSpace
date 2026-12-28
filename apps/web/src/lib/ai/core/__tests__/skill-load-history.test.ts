/**
 * #3073 end to end: a real built-in skill, loaded in one turn, through the real history
 * assembly (sanitize, compaction window, caps, elision, SDK conversion, per-step cap).
 */
import { describe, it, vi } from 'vitest';
import type { ToolSet, UIMessage } from 'ai';
import { assert } from '@/test/riteway';
import { BUILTIN_COMMANDS } from '@pagespace/lib/commands/command-core';
import { getSkillBody } from '@/lib/ai/skills/skill-bodies';

vi.mock('@/lib/ai/core/compaction/compaction-repository', () => ({ getState: vi.fn() }));
vi.mock('@/lib/ai/core/compaction/compaction-service', () => ({ runCompaction: vi.fn() }));

import { agentLoopPrepareStep, finishModelRequest, prepareHistoryForModel } from '../context-assembly';
import { buildSkillLoadResult } from '../command-processor';

const loadResult = (name: string) =>
  buildSkillLoadResult({
    commandId: `builtin:${name}`,
    trigger: name,
    label: name,
    scope: 'builtin',
    description: name,
    entryPage: null,
    children: [],
    dynamicContent: getSkillBody(name) ?? undefined,
  });

const longSkills = BUILTIN_COMMANDS.map((c) => c.trigger).filter((name) => (getSkillBody(name)?.length ?? 0) > 8_000);

async function sentOnNextTurn(name: string): Promise<string[]> {
  const history = [
    { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'start' }] },
    {
      id: 'a1',
      role: 'assistant',
      parts: [
        { type: 'tool-load_skill', toolCallId: 's1', state: 'output-available', input: { name }, output: loadResult(name) },
        { type: 'text', text: 'Loaded.' },
      ],
    },
    { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'continue' }] },
  ] as unknown as UIMessage[];
  const prepared = await prepareHistoryForModel({
    history,
    conversationId: 'c1',
    source: 'page',
    pageId: 'p1',
    summaryState: null,
    model: 'claude-sonnet-4',
    provider: 'anthropic',
    user: { id: 'u' },
    spend: { kind: 'personal' },
  });
  const { modelMessages, stableBoundaryIndex } = await finishModelRequest({ prepared, tools: {} as ToolSet });
  const { messages } = agentLoopPrepareStep(stableBoundaryIndex)({ messages: modelMessages });
  return messages.flatMap((m) =>
    m.role === 'tool' ? m.content.flatMap((p) => (p.type === 'tool-result' && p.output.type === 'text' ? [p.output.value] : [])) : [],
  );
}

describe('a built-in skill on the turn after it was loaded', () => {
  it('has built-in skills longer than the 8,000-character history cap to check', () => {
    assert({ given: 'the built-in skills', should: 'include some over the cap', actual: longSkills.length > 0, expected: true });
  });

  it.each(longSkills)('sends %s whole, reload line included', async (name) => {
    const [sent] = await sentOnNextTurn(name);
    assert({
      given: `${name} (${getSkillBody(name)?.length} characters) loaded on the previous turn`,
      should: 'reach the model with its whole body and the reload line',
      actual: [sent.includes(getSkillBody(name) ?? '?'), sent.includes(`call load_skill("${name}") again to restore it.`), sent === loadResult(name)],
      expected: [true, true, true],
    });
  });
});
