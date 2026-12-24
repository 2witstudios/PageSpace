import { afterEach, describe, expect, it } from 'vitest';
import type { UIMessage } from 'ai';
import { runReplayConversation } from '../../../../../ai-evals/harness/replay-conversation';
import { withRealSandbox, type RealSandbox } from '../../../../../ai-evals/harness/real-sandbox';
import type { ReplayPart, ReplayTurnResult } from '../../../../../ai-evals/harness/replay-turn';
import type { ReplaySurface } from '../replay-surface';

const first: UIMessage = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'help with quotes' }] };
const say = (text: string): ReplayPart[] => [{ type: 'text', text }];
const ask = (): ReplayPart[] => [{ type: 'tool-ask_user', toolCallId: 'q1', toolName: 'ask_user', input: { questions: [{ header: 'Work', question: 'What kind?' }] } }];

/** Plays `turns` in order and records the history each one was rendered from. */
async function play(turns: Array<Partial<ReplayTurnResult>>, script: { answers?: string[]; replies?: string[] }) {
  const seen: UIMessage[][] = [];
  let i = 0;
  const result = await runReplayConversation({
    history: [first],
    script,
    render: async (history) => {
      seen.push(structuredClone(history));
      return {} as ReplaySurface;
    },
    runTurn: async () => ({
      parts: [], usage: { inputTokens: 10, outputTokens: 1, cachedInputTokens: 0 }, latencyMs: 5, steps: 1, finishReason: 'stop', costDollars: 0.01, ...turns[i++],
    }),
  });
  return { result, seen };
}

describe('runReplayConversation', () => {
  it('given no script, should run exactly one turn', async () => {
    const { result, seen } = await play([{ parts: say('hi') }], {});
    expect(seen).toHaveLength(1);
    expect(result.parts).toEqual(say('hi'));
  });

  it('given a paused question and an answer, should resume with it as the tool result', async () => {
    const { result, seen } = await play([{ parts: ask() }, { parts: say('made it') }], { answers: ['mowing'], replies: [] });
    expect(seen[1].map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(seen[1][1].parts[0]).toMatchObject({ state: 'output-available', output: { answers: [{ question: 'What kind?', otherText: 'mowing' }] } });
    expect(result.parts.map((p) => p.type)).toEqual(['tool-ask_user', 'text']);
  });

  it('given a question nobody answers, should end there and not spend a reply on it', async () => {
    const { result, seen } = await play([{ parts: ask() }], { replies: ['nice'] });
    expect(seen).toHaveLength(1);
    expect(result.parts[0].state).toBeUndefined();
  });

  it('given replies, should send one after each finished turn and total the usage and cost', async () => {
    const { result, seen } = await play([{ parts: say('a') }, { parts: say('b') }, { parts: say('c') }], { replies: ['one', 'two'] });
    expect(seen[2].map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(result.parts.map((p) => p.text)).toEqual(['a', 'one', 'b', 'two', 'c']);
    expect(result.usage.inputTokens).toBe(30);
    expect(result.costDollars).toBeCloseTo(0.03);
  });

  it('given a turn that errors, should stop and keep the error', async () => {
    const { result, seen } = await play([{ error: 'boom', finishReason: 'error' }], { replies: ['one'] });
    expect(seen).toHaveLength(1);
    expect(result.error).toBe('boom');
  });
});

describe('withRealSandbox', () => {
  let sandbox: RealSandbox;
  afterEach(() => sandbox.dispose());
  const open = () => (sandbox = withRealSandbox((call) => ({ fixture: call.toolName })));

  it('should write, read and edit real files, and leave other tools to the fixtures', () => {
    const { execute } = open();
    expect(execute({ toolName: 'writeFile', input: { path: '/workspace/a/q.txt', content: 'one two' } })).toMatchObject({ success: true, bytesWritten: 7 });
    expect(execute({ toolName: 'editFile', input: { path: 'a/q.txt', oldString: 'one two', newString: '1' } })).toMatchObject({ success: true });
    expect(execute({ toolName: 'readFile', input: { path: 'a/q.txt' } })).toMatchObject({ content: '1' });
    expect(execute({ toolName: 'create_page', input: {} })).toEqual({ fixture: 'create_page' });
  });

  it('given a file that does not exist, should say so', () => {
    const { execute } = open();
    for (const toolName of ['readFile', 'editFile']) {
      expect(execute({ toolName, input: { path: 'nope.txt', oldString: 'a', newString: 'b' } })).toMatchObject({ success: false, error: 'File not found: nope.txt' });
    }
  });

  it('should refuse a path outside its directory', () => {
    expect(open().execute({ toolName: 'writeFile', input: { path: '../../escape.txt', content: 'x' } })).toMatchObject({ success: false });
  });

  it.runIf(process.platform === 'darwin')('should really run commands, showing /workspace rather than the host path', () => {
    const { execute } = open();
    execute({ toolName: 'writeFile', input: { path: 'add.sh', content: 'echo $((40 + 2)); pwd' } });
    expect(execute({ toolName: 'bash', input: { command: 'bash /workspace/add.sh' } })).toMatchObject({ success: true, exitCode: 0, stdout: '42\n/workspace\n' });
  });
});
