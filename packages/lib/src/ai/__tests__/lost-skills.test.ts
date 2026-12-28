/** #3548: which skills a history loaded that the model no longer receives whole. */
import { describe, expect, it } from 'vitest';
import type { CompactionMessage, CompactionMessagePart } from '../context-window';
import { lostSkillsIn, wholeSkillsIn } from '../skill-loads';

const whole = (name: string) => `<skill_instructions name="${name}">\nrules\n</skill_instructions>`;
const cut = (name: string) => `<skill_instructions name="${name}">\nru`;
const turn = (...parts: CompactionMessagePart[]): CompactionMessage => ({ role: 'assistant', parts });

describe.each([
  ['direct', (name: string, output: string) => turn({ type: 'tool-load_skill', input: { name }, output })],
  ['through execute_tool', (name: string, output: string) => turn({ type: 'tool-execute_tool', input: { tool_name: 'load_skill', parameters: { name } }, output })],
])('lostSkillsIn (%s)', (_label, load) => {
  const lost = (history: CompactionMessage[], received: CompactionMessage[]) => lostSkillsIn(history, wholeSkillsIn(received));

  it('names each skill the received messages do not hold whole, once, in load order', () => {
    const history = [load('b', whole('b')), load('a', whole('a')), load('b', whole('b')), load('c', whole('c'))];
    expect(lost(history, [history[3]])).toEqual(['b', 'a']);
    expect(lost(history, [load('b', cut('b')), history[1], history[3]])).toEqual(['b']);
  });

  it('is empty when every skill is still held, and when a skill only ever failed to load', () => {
    const history = [load('a', whole('a')), load('a', 'Loading "a" failed unexpectedly.')];
    expect(lost(history, history)).toEqual([]);
    expect(lost([history[1]], [])).toEqual([]);
  });
});
