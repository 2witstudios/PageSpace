import { describe, expect, it } from 'vitest';
import { createFixtureExecutor, NoFixtureError } from '../hermetic-executor';
import { renderReplaySurface } from '../replay-surface';

const fixtures = [
  { toolName: 'bash', input: { command: 'npm test' }, output: { exitCode: 1, stdout: '2 failed' } },
  { toolName: 'bash', input: {}, output: { exitCode: 0, stdout: '' } },
  { toolName: 'list_agents', input: { driveId: 'd1' }, output: { agents: [{ id: 'a1' }] } },
  { toolName: 'move_page', input: { pageId: 'p1', newParentId: 'f2' }, errorText: 'Target folder is in another drive' },
  { toolName: 'create_page', input: { title: 'Plan', content: { kind: 'doc' } }, output: { id: 'p9' } },
];

describe('fixture executor (scenarios)', () => {
  it('given a call whose arguments include every fixture argument, should return that fixture even with extra arguments', () => {
    const ex = createFixtureExecutor(fixtures);
    expect(ex.execute({ toolName: 'list_agents', input: { driveId: 'd1', limit: 20 } })).toEqual({ agents: [{ id: 'a1' }] });
    expect(ex.execute({ toolName: 'create_page', input: { title: 'Plan', type: 'DOCUMENT', content: { kind: 'doc' } } })).toEqual({ id: 'p9' });
  });

  it('given several fixtures that match, should use the most specific one', () => {
    const ex = createFixtureExecutor(fixtures);
    expect(ex.execute({ toolName: 'bash', input: { command: 'npm test', timeout: 600 } })).toEqual({ exitCode: 1, stdout: '2 failed' });
    expect(ex.execute({ toolName: 'bash', input: { command: 'ls' } })).toEqual({ exitCode: 0, stdout: '' });
  });

  it('given several fixtures with the same tool and arguments, should answer them in order and repeat the last', () => {
    const ex = createFixtureExecutor([
      { toolName: 'list_pages', input: { driveId: 'd1' }, output: { pages: [] } },
      { toolName: 'create_page', input: {}, output: { id: 'f1' } },
      { toolName: 'list_pages', input: { driveId: 'd1' }, output: { pages: [{ id: 'f1', title: 'Archive' }] } },
    ]);
    expect(ex.execute({ toolName: 'list_pages', input: { driveId: 'd1' } })).toEqual({ pages: [] });
    expect(ex.execute({ toolName: 'create_page', input: { title: 'Archive' } })).toEqual({ id: 'f1' });
    expect(ex.execute({ toolName: 'list_pages', input: { driveId: 'd1' } })).toEqual({ pages: [{ id: 'f1', title: 'Archive' }] });
    expect(ex.execute({ toolName: 'list_pages', input: { driveId: 'd1', depth: 2 } })).toEqual({ pages: [{ id: 'f1', title: 'Archive' }] });
  });

  it('given a fixture recorded as an error, should fail the call with that error', () => {
    const ex = createFixtureExecutor(fixtures);
    expect(() => ex.execute({ toolName: 'move_page', input: { pageId: 'p1', newParentId: 'f2' } })).toThrow('Target folder is in another drive');
  });

  it('given a call no fixture matches, should throw an explicit no-fixture error instead of a fake success', () => {
    const ex = createFixtureExecutor(fixtures);
    expect(() => ex.execute({ toolName: 'list_agents', input: { driveId: 'd2' } })).toThrow(NoFixtureError);
    expect(() => ex.execute({ toolName: 'read_page', input: { pageId: 'p1' } })).toThrow(/no fixture for read_page/i);
    expect(ex.stats()).toEqual({ exact: 0, similar: 0, stub: 0, missing: 2 });
  });

  it('given search mode, should serve fixtures to deferred tools called through execute_tool', async () => {
    const ex = createFixtureExecutor(fixtures);
    const surface = await renderReplaySurface({
      agent: { surface: 'page', title: 'Eval', systemPrompt: null, enabledTools: null, toolExposureMode: 'search', sandboxEnabled: false, webSearchEnabled: false, provider: 'glm', model: 'glm-5.3' },
      history: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
      now: 0,
      timezone: 'UTC',
      codeExecutionEnabled: true,
      execute: ex.execute,
    });
    const result = await surface.tools.execute_tool.execute?.(
      { tool_name: 'list_agents', parameters: { driveId: 'd1' } },
      { toolCallId: 't1', messages: [], experimental_context: surface.experimentalContext },
    );
    expect(JSON.stringify(result)).toContain('a1');
    expect(ex.stats().missing).toBe(0);
  });
});
