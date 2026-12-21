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

describe('fixture executor: fixtures that answer what the agent actually did', () => {
  it('given a $match argument, should match a string argument by regular expression and fill {{match.N}} from its groups', () => {
    const ex = createFixtureExecutor([
      { toolName: 'bash', input: { command: { $match: '^echo (\\w+)' } }, output: { exitCode: 0, stdout: '{{match.1}}\n' } },
      { toolName: 'bash', input: { command: { $match: 'python3? \\S+\\.py' } }, output: { exitCode: 0, stdout: '23 images' } },
      { toolName: 'bash', input: {}, output: { exitCode: 0, stdout: '' } },
    ]);
    expect(ex.execute({ toolName: 'bash', input: { command: 'echo hello' } })).toEqual({ exitCode: 0, stdout: 'hello\n' });
    expect(ex.execute({ toolName: 'bash', input: { command: 'cd /workspace && python3 check.py' } })).toEqual({ exitCode: 0, stdout: '23 images' });
    expect(ex.execute({ toolName: 'bash', input: { command: 'mkdir out' } })).toEqual({ exitCode: 0, stdout: '' });
    expect(ex.execute({ toolName: 'bash', input: { command: 42 } })).toEqual({ exitCode: 0, stdout: '' });
  });

  it('given {{input.KEY}} and {{bytes input.KEY}} templates, should echo the call: a whole-string template keeps the value type', () => {
    const ex = createFixtureExecutor([
      { toolName: 'writeFile', input: {}, output: { success: true, path: '{{input.path}}', bytesWritten: '{{bytes input.content}}', note: 'wrote {{input.path}}' } },
    ]);
    expect(ex.execute({ toolName: 'writeFile', input: { path: 'probe.txt', content: 'héllo' } })).toEqual({
      success: true,
      path: 'probe.txt',
      bytesWritten: 6,
      note: 'wrote probe.txt',
    });
  });

  it('given a $written path, should match only a path written earlier in the run and return it with {{file input.KEY}}', () => {
    const ex = createFixtureExecutor([
      { toolName: 'writeFile', input: {}, output: { success: true, path: '{{input.path}}' } },
      { toolName: 'readFile', input: { path: { $written: true } }, output: { success: true, path: '{{input.path}}', content: '{{file input.path}}' } },
      { toolName: 'readFile', input: {}, output: { success: false, error: 'ENOENT: no such file or directory' } },
    ]);
    expect(ex.execute({ toolName: 'readFile', input: { path: 'check.py' } })).toEqual({ success: false, error: 'ENOENT: no such file or directory' });
    ex.execute({ toolName: 'writeFile', input: { path: 'check.py', content: 'print(1)\n' } });
    // Paths are compared from the sandbox root: /workspace/x, ./x and x are one file.
    expect(ex.execute({ toolName: 'readFile', input: { path: '/workspace/check.py' } })).toEqual({ success: true, path: '/workspace/check.py', content: 'print(1)\n' });
    expect(ex.execute({ toolName: 'readFile', input: { path: 'other.py' } })).toEqual({ success: false, error: 'ENOENT: no such file or directory' });
  });

  it('given $files in an output, should record those files as written (keys templated) and leave them out of the result', () => {
    const ex = createFixtureExecutor([
      { toolName: 'bash', input: { command: { $match: '^cat ([\\w./-]+)$' } }, output: { stdout: '{{file match.1}}' } },
      { toolName: 'bash', input: { command: { $match: '> ([\\w./-]+)$' } }, output: { stdout: '', $files: { '{{match.1}}': '23 images\n' } } },
      { toolName: 'readFile', input: { path: { $written: true } }, output: { content: '{{file input.path}}' } },
    ]);
    expect(ex.execute({ toolName: 'bash', input: { command: 'python3 scan.py > report.txt' } })).toEqual({ stdout: '' });
    expect(ex.execute({ toolName: 'readFile', input: { path: '/workspace/report.txt' } })).toEqual({ content: '23 images\n' });
    expect(ex.execute({ toolName: 'bash', input: { command: 'cat ./report.txt' } })).toEqual({ stdout: '23 images\n' });
  });

  it('given $after, should match only when the most recent call to that tool matches, so a shell read answers what was typed', () => {
    const ex = createFixtureExecutor([
      { toolName: 'send_shell', input: {}, output: { success: true, shellId: 'sh_1' } },
      { toolName: 'read_shell', input: { $after: { tool: 'send_shell', input: { keystrokes: { $match: 'python3' } } } }, output: { output: '23 images' } },
      { toolName: 'read_shell', input: {}, output: { output: '$ ' } },
    ]);
    expect(ex.execute({ toolName: 'read_shell', input: { shellId: 'sh_1' } })).toEqual({ output: '$ ' });
    ex.execute({ toolName: 'send_shell', input: { shellId: 'sh_1', keystrokes: 'python3 check.py\n' } });
    expect(ex.execute({ toolName: 'read_shell', input: { shellId: 'sh_1' } })).toEqual({ output: '23 images' });
    ex.execute({ toolName: 'send_shell', input: { shellId: 'sh_1', keystrokes: 'ls\n' } });
    expect(ex.execute({ toolName: 'read_shell', input: { shellId: 'sh_1' } })).toEqual({ output: '$ ' });
  });
});
