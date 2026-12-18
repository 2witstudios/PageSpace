import { describe, it, expect, vi } from 'vitest';
import type { Tool, ToolSet } from 'ai';
import { z } from 'zod';
import {
  buildCallableTool,
  buildCallableToolSet,
  withCallableTools,
  type LoadedCallableTool,
} from '../callable-tool-surface';

const def = (overrides: Partial<LoadedCallableTool> = {}): LoadedCallableTool => ({
  id: 'tl_1',
  name: 'dedupe_leads',
  description: 'Dedupe a leads CSV by email',
  sourcePageId: 'pg_1',
  environmentId: null,
  timeoutMs: null,
  accounts: null,
  version: 2,
  runtime: 'python',
  code: 'print(1)',
  inputSchema: { type: 'object', properties: { csvPath: { type: 'string' } }, required: ['csvPath'] },
  ...overrides,
});

function runners(bashResult: unknown = { success: true, stdout: '{"kept":3}', stderr: '', exitCode: 0, truncated: false }) {
  const writeFile = vi.fn(async (input: { path: string }) => ({ success: true, path: input.path, bytesWritten: 1 }));
  const bash = vi.fn(async () => bashResult);
  return {
    writeFile,
    bash,
    tools: { writeFile: { execute: writeFile } as unknown as Tool, bash: { execute: bash } as unknown as Tool },
  };
}

const options = { toolCallId: 'call_abcdef123', messages: [], experimental_context: { userId: 'usr_1' } };
const exec = (t: Tool, args: unknown) => (t.execute as (a: unknown, o: unknown) => Promise<Record<string, unknown>>)(args, options);

describe('buildCallableTool', () => {
  it('exposes the saved schema so a bad call is rejected before anything runs', () => {
    const r = runners();
    const t = buildCallableTool(def(), r.tools) as Tool;
    const schema = t.inputSchema as z.ZodType;
    expect(schema.safeParse({ csvPath: 'a.csv' }).success).toBe(true);
    expect(schema.safeParse({}).success).toBe(false);
    expect(t.description).toContain('Dedupe a leads CSV by email');
    expect(t.description).toContain('v2');
  });

  it('runs through the CALLER\'s writeFile then bash, with the same options (so every gate applies)', async () => {
    const r = runners();
    const t = buildCallableTool(def(), r.tools) as Tool;
    const result = await exec(t, { csvPath: 'leads.csv' });
    expect(result).toEqual({ success: true, tool: 'dedupe_leads@v2', output: { kept: 3 } });
    expect(r.writeFile).toHaveBeenCalledTimes(2);
    expect(r.writeFile.mock.calls[0]).toEqual([{ path: '.pagespace/tools/dedupe_leads-tl_1/v2/main-call_abcdef123.py', content: 'print(1)' }, options]);
    expect(r.writeFile.mock.calls[1][0]).toEqual({
      path: '.pagespace/tools/dedupe_leads-tl_1/v2/in-call_abcdef123.json', content: '{"csvPath":"leads.csv"}',
    });
    const [bashInput, bashOptions] = r.bash.mock.calls[0] as unknown as [{ command: string }, unknown];
    expect(bashInput.command).toContain(
      'python3 -u .pagespace/tools/dedupe_leads-tl_1/v2/main-call_abcdef123.py < .pagespace/tools/dedupe_leads-tl_1/v2/in-call_abcdef123.json',
    );
    expect(bashOptions).toBe(options);
  });

  it('addresses its saved environment and timeout on every call', async () => {
    const r = runners();
    const t = buildCallableTool(def({ environmentId: 'env_9', timeoutMs: 300000 }), r.tools) as Tool;
    await exec(t, { csvPath: 'x' });
    expect(r.writeFile.mock.calls[0][0]).toMatchObject({ environmentId: 'env_9' });
    expect(r.bash.mock.calls[0]).toEqual([expect.objectContaining({ environmentId: 'env_9', timeoutMs: 300000 }), options]);
  });

  describe('given the tool declares accounts (ADR 0012 relay)', () => {
    it('runs bash with those accounts, so its requests go through the CALLER\'s own relay and grants', async () => {
      const r = runners();
      const t = buildCallableTool(def({ accounts: ['acct_billing'] }), r.tools) as Tool;
      await exec(t, { csvPath: 'x' });
      expect(r.bash.mock.calls[0]).toEqual([expect.objectContaining({ accounts: ['acct_billing'] }), options]);
      expect(t.description).toContain('acct_billing');
    });

    it('declares no accounts when the tool has none', async () => {
      const r = runners();
      const t = buildCallableTool(def(), r.tools) as Tool;
      await exec(t, { csvPath: 'x' });
      expect((r.bash.mock.calls[0] as unknown as [unknown])[0]).not.toHaveProperty('accounts');
    });

    it('keeps the relay summary on the result, so approvals the script hit are shown and counted', async () => {
      const accounts = { requests: 2, byAccount: [], approvalsRequired: [{ accountId: 'acct_billing', requestDigest: 'd1' }] };
      const r = runners({ success: true, stdout: '{"ok":1}', stderr: '', exitCode: 0, truncated: false, accounts });
      const t = buildCallableTool(def({ accounts: ['acct_billing'] }), r.tools) as Tool;
      expect(await exec(t, { csvPath: 'x' })).toEqual({ success: true, tool: 'dedupe_leads@v2', output: { ok: 1 }, accounts });
    });

    it('passes a relay refusal through as the tool\'s failure', async () => {
      const r = runners({ success: false, reason: 'relay_shared_sandbox', error: 'Use http_request' });
      const t = buildCallableTool(def({ accounts: ['acct_billing'] }), r.tools) as Tool;
      expect(await exec(t, { csvPath: 'x' })).toMatchObject({ success: false, reason: 'relay_shared_sandbox', error: 'Use http_request' });
    });
  });

  it('given bash refuses with nothing pending, should blank this call\'s staged script and input', async () => {
    const r = runners({ success: false, reason: 'relay_shared_sandbox', error: 'Use http_request' });
    const t = buildCallableTool(def({ accounts: ['acct_billing'] }), r.tools) as Tool;
    await exec(t, { csvPath: 'private.csv' });
    const blanked = r.writeFile.mock.calls.slice(2).map(([input]) => input);
    expect(blanked).toEqual([
      { path: '.pagespace/tools/dedupe_leads-tl_1/v2/main-call_abcdef123.py', content: '' },
      { path: '.pagespace/tools/dedupe_leads-tl_1/v2/in-call_abcdef123.json', content: '' },
    ]);
  });

  it('given bash is waiting on a local approval, should leave the staged files for the approved command', async () => {
    const r = runners({ success: false, reason: 'local_approval_required', challengeId: 'ch_1', error: 'Approve on your computer' });
    const t = buildCallableTool(def(), r.tools) as Tool;
    await exec(t, { csvPath: 'x' });
    expect(r.writeFile).toHaveBeenCalledTimes(2);
  });

  it('stops before bash when the code cannot be written, passing the refusal through', async () => {
    const r = runners();
    r.writeFile.mockResolvedValueOnce({ success: false, error: 'Approve this on your computer', reason: 'local_approval_required', challengeId: 'ch_1' } as never);
    const t = buildCallableTool(def(), r.tools) as Tool;
    const result = await exec(t, { csvPath: 'x' });
    expect(result).toEqual({
      success: false, tool: 'dedupe_leads@v2', error: 'Approve this on your computer', reason: 'local_approval_required', challengeId: 'ch_1',
    });
    expect(r.bash).not.toHaveBeenCalled();
  });

  it('reports a script failure to the caller with stderr, but records only the runner\'s reason for shared health', async () => {
    const r = runners({ success: true, stdout: '', stderr: 'KeyError: email', exitCode: 1, truncated: false });
    const recordRun = vi.fn(async () => undefined);
    const t = buildCallableTool(def(), r.tools, recordRun) as Tool;
    const result = await exec(t, { csvPath: 'x' });
    expect(result).toMatchObject({ success: false, exitCode: 1, stderr: 'KeyError: email', sourcePageId: 'pg_1' });
    // A drive tool's health is readable by every member: the caller's stderr (their input, their accounts' data) stays out.
    expect(recordRun).toHaveBeenCalledWith('tl_1', { success: false, error: 'dedupe_leads v2 exited with code 1' });
  });

  it('never lets a failing health write fail the call', async () => {
    const r = runners();
    const t = buildCallableTool(def(), r.tools, async () => { throw new Error('db down'); }) as Tool;
    await expect(exec(t, { csvPath: 'x' })).resolves.toMatchObject({ success: true });
  });

  it('is left out when its stored schema no longer compiles', () => {
    expect(buildCallableTool(def({ inputSchema: { type: 'string' } }), runners().tools)).toBeNull();
  });

  describe('given the tool is republished during the turn', () => {
    it('runs the CURRENT version, so a fix published with update_tool works on the very next call', async () => {
      const r = runners();
      const current = vi.fn(async () => def({ version: 3, code: 'print(3)' }));
      const t = buildCallableTool(def(), r.tools, undefined, current) as Tool;
      const result = await exec(t, { csvPath: 'x' });
      expect(current).toHaveBeenCalledWith('tl_1');
      expect(result).toMatchObject({ success: true, tool: 'dedupe_leads@v3' });
      expect(r.writeFile.mock.calls[0][0]).toEqual({ path: '.pagespace/tools/dedupe_leads-tl_1/v3/main-call_abcdef123.py', content: 'print(3)' });
    });

    it('refuses input the new version\'s schema rejects, and says when the new input is callable', async () => {
      const r = runners();
      const current = async () => def({
        version: 3,
        inputSchema: { type: 'object', properties: { inputPath: { type: 'string' } }, required: ['inputPath'] },
      });
      const t = buildCallableTool(def(), r.tools, undefined, current) as Tool;
      const result = await exec(t, { csvPath: 'x' });
      expect(result).toMatchObject({ success: false, tool: 'dedupe_leads@v3' });
      expect(String(result.error)).toContain('next message');
      expect(r.bash).not.toHaveBeenCalled();
    });

    it('refuses to run a tool that was deleted or disabled since the turn began', async () => {
      const r = runners();
      const t = buildCallableTool(def(), r.tools, undefined, async () => null) as Tool;
      const result = await exec(t, { csvPath: 'x' });
      expect(result).toMatchObject({ success: false, tool: 'dedupe_leads@v2' });
      expect(r.bash).not.toHaveBeenCalled();
    });

    it('refuses, retryably, when the current-version lookup fails: it may have been disabled or deleted', async () => {
      const r = runners();
      const t = buildCallableTool(def(), r.tools, undefined, async () => { throw new Error('db down'); }) as Tool;
      const result = await exec(t, { csvPath: 'x' });
      expect(result).toMatchObject({ success: false, tool: 'dedupe_leads@v2', retryable: true });
      expect(r.bash).not.toHaveBeenCalled();
    });

    it('applies an in-place timeout or environment change on the next call, without a republish', async () => {
      const r = runners();
      const t = buildCallableTool(def({ timeoutMs: 30000 }), r.tools, undefined, async () => def({ timeoutMs: 5000, environmentId: 'env_2' })) as Tool;
      await exec(t, { csvPath: 'x' });
      expect((r.bash.mock.calls[0] as unknown as [unknown])[0]).toMatchObject({ timeoutMs: 5000, environmentId: 'env_2' });
      expect(r.writeFile.mock.calls[0][0]).toMatchObject({ environmentId: 'env_2' });
    });
  });
});

describe('buildCallableToolSet', () => {
  it('keys tools as tool__<name>, sorted, so the tool array is stable across requests', () => {
    const set = buildCallableToolSet([def({ id: 'b', name: 'zeta' }), def({ id: 'a', name: 'alpha' })], runners().tools);
    expect(Object.keys(set)).toEqual(['tool__alpha', 'tool__zeta']);
  });
});

describe('withCallableTools', () => {
  const base = () => ({ ...runners().tools, read_page: {} as Tool }) as ToolSet;

  it('adds nothing when the turn cannot run code', async () => {
    const tools = { read_page: {} as Tool } as ToolSet;
    const load = vi.fn(async () => [def()]);
    expect(await withCallableTools({ tools, allowlist: null, load })).toBe(tools);
    expect(load).not.toHaveBeenCalled();
  });

  it('adds every visible tool for an unrestricted agent', async () => {
    const result = await withCallableTools({ tools: base(), allowlist: null, load: async () => [def()] });
    expect(Object.keys(result)).toContain('tool__dedupe_leads');
  });

  it('treats a configured allowlist as an allowlist for callable tools too', async () => {
    const load = async () => [def(), def({ id: 'tl_2', name: 'scrape_site' })];
    const result = await withCallableTools({ tools: base(), allowlist: ['bash', 'writeFile', 'tool__scrape_site'], load });
    expect(Object.keys(result)).toContain('tool__scrape_site');
    expect(Object.keys(result)).not.toContain('tool__dedupe_leads');
  });

  it('degrades to no callable tools when loading fails', async () => {
    const tools = base();
    expect(await withCallableTools({ tools, allowlist: null, load: async () => { throw new Error('boom'); } })).toBe(tools);
  });
});
