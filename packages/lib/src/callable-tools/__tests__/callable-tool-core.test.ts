import { describe, it, expect } from 'vitest';
import {
  CALLABLE_TOOL_PREFIX,
  callableToolKey,
  isCallableToolKey,
  validateCallableToolName,
  inferRuntime,
  validateToolCode,
  findLiteralSecrets,
  planToolRun,
  shapeToolRunResult,
  MAX_TOOL_CODE_BYTES,
  MAX_TOOL_INPUT_BYTES,
  describeToolsBackedByPage,
  validateToolAccounts,
} from '../callable-tool-core';

describe('callable tool names', () => {
  it('keys a tool as tool__<name> so it can never collide with a built-in tool', () => {
    expect(CALLABLE_TOOL_PREFIX).toBe('tool__');
    expect(callableToolKey('dedupe_leads')).toBe('tool__dedupe_leads');
    expect(isCallableToolKey('tool__dedupe_leads')).toBe(true);
    expect(isCallableToolKey('bash')).toBe(false);
    expect(isCallableToolKey('int__github__list_repos')).toBe(false);
  });

  it('accepts snake_case names up to 48 characters', () => {
    expect(validateCallableToolName('dedupe_leads')).toEqual({ valid: true });
    expect(validateCallableToolName('a'.repeat(48))).toEqual({ valid: true });
    expect(validateCallableToolName('scrape2csv')).toEqual({ valid: true });
  });

  it('rejects names a provider would refuse or that read badly', () => {
    for (const bad of ['', 'Dedupe', 'dedupe-leads', '_x', 'x_', 'a__b', '9lives', 'a'.repeat(49), 'has space']) {
      expect(validateCallableToolName(bad).valid).toBe(false);
    }
    expect(validateCallableToolName(42).valid).toBe(false);
  });
});

describe('inferRuntime', () => {
  it('reads the runtime from the source page title extension', () => {
    expect(inferRuntime('dedupe.py')).toBe('python');
    expect(inferRuntime('scrape.mjs')).toBe('node');
    expect(inferRuntime('scrape.js')).toBe('node');
    expect(inferRuntime('backup.sh')).toBe('bash');
    expect(inferRuntime('Notes')).toBeNull();
    expect(inferRuntime('main.ts')).toBeNull();
  });
});

describe('validateToolCode', () => {
  it('rejects empty and oversized code', () => {
    expect(validateToolCode('   ').valid).toBe(false);
    expect(validateToolCode('x'.repeat(MAX_TOOL_CODE_BYTES + 1)).valid).toBe(false);
    expect(validateToolCode('print(1)')).toEqual({ valid: true });
  });

  it('rejects code that embeds a literal secret, naming the kind', () => {
    const result = validateToolCode('KEY = "sk-ant-api03-' + 'a'.repeat(40) + '"');
    expect(result.valid).toBe(false);
    if (result.valid) return;
    expect(result.error).toMatch(/Anthropic API key/);
  });
});

describe('findLiteralSecrets', () => {
  it('finds common credential shapes', () => {
    expect(findLiteralSecrets('t = "ghp_' + 'A'.repeat(36) + '"')).toContain('GitHub token');
    expect(findLiteralSecrets('AKIA' + 'B'.repeat(16))).toContain('AWS access key id');
    expect(findLiteralSecrets('-----BEGIN RSA PRIVATE KEY-----')).toContain('private key');
    expect(findLiteralSecrets('xoxb-123456789012-abcdefghijkl')).toContain('Slack token');
    expect(findLiteralSecrets('sk-' + 'c'.repeat(40))).toContain('OpenAI-style API key');
  });

  it('does not flag ordinary code that reads secrets from the environment', () => {
    expect(findLiteralSecrets('key = os.environ["API_KEY"]\nprint("sk-")')).toEqual([]);
  });
});

describe('planToolRun', () => {
  const base = {
    name: 'dedupe_leads',
    version: 3,
    runtime: 'python' as const,
    code: 'import json,sys\nprint(json.dumps(json.load(sys.stdin)))',
    args: { csvPath: 'leads.csv' },
    callId: 'abc123',
    toolId: 'tl1abc',
  };

  it('writes the pinned code under a per-version directory and the args to a per-call file', () => {
    const plan = planToolRun(base);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.files).toEqual([
      { path: '.pagespace/tools/dedupe_leads-tl1abc/v3/main-abc123.py', content: base.code },
      { path: '.pagespace/tools/dedupe_leads-tl1abc/v3/in-abc123.json', content: '{"csvPath":"leads.csv"}' },
    ]);
  });

  it('runs the script with the args on stdin, labels the run for the audit log, and cleans up this call\'s files', () => {
    const plan = planToolRun(base);
    if (!plan.ok) throw new Error('expected ok');
    const dir = '.pagespace/tools/dedupe_leads-tl1abc/v3';
    expect(plan.command.startsWith(': pagespace-tool dedupe_leads@v3;')).toBe(true);
    expect(plan.command).toContain(`PAGESPACE_TOOL_INPUT=${dir}/in-abc123.json python3 -u ${dir}/main-abc123.py < ${dir}/in-abc123.json`);
    expect(plan.command.endsWith(`rm -f ${dir}/in-abc123.json ${dir}/main-abc123.py; exit $status`)).toBe(true);
  });

  it('gives each call its own copy of the script, so a concurrent call never truncates the one running', () => {
    const a = planToolRun({ ...base, callId: 'callAAA' });
    const b = planToolRun({ ...base, callId: 'callBBB' });
    if (!a.ok || !b.ok) throw new Error('expected ok');
    expect(a.files[0].path).not.toBe(b.files[0].path);
  });

  it('runs from the environment root, so relative input paths mean what they mean to bash', () => {
    const plan = planToolRun(base);
    if (!plan.ok) throw new Error('expected ok');
    expect(plan.command).not.toMatch(/\bcd\b/);
  });

  it('picks the interpreter and file name per runtime', () => {
    const node = planToolRun({ ...base, runtime: 'node' });
    const bash = planToolRun({ ...base, runtime: 'bash' });
    if (!node.ok || !bash.ok) throw new Error('expected ok');
    // .js, not .mjs: Node detects ESM or CommonJS from the code itself, as it did when the script was tested.
    expect(node.files[0].path.endsWith('/main-abc123.js')).toBe(true);
    expect(node.command).toContain('node .pagespace/tools/dedupe_leads-tl1abc/v3/main-abc123.js');
    expect(bash.files[0].path.endsWith('/main-abc123.sh')).toBe(true);
    expect(bash.command).toContain('bash .pagespace/tools/dedupe_leads-tl1abc/v3/main-abc123.sh');
  });

  it('refuses a call id or name that could break out of the quoted command', () => {
    expect(planToolRun({ ...base, callId: 'x; rm -rf /' }).ok).toBe(false);
    expect(planToolRun({ ...base, name: 'a;b' }).ok).toBe(false);
    expect(planToolRun({ ...base, toolId: '../x' }).ok).toBe(false);
  });

  it('keys the directory by the tool id, so two same-name tools at the same version never share a file', () => {
    const mine = planToolRun({ ...base, toolId: 'tlPersonal' });
    const drives = planToolRun({ ...base, toolId: 'tlDrive' });
    if (!mine.ok || !drives.ok) throw new Error('expected ok');
    expect(mine.files[0].path).not.toBe(drives.files[0].path);
  });

  it('refuses oversized args', () => {
    const plan = planToolRun({ ...base, args: { blob: 'x'.repeat(MAX_TOOL_INPUT_BYTES) } });
    expect(plan.ok).toBe(false);
  });
});

describe('shapeToolRunResult', () => {
  const meta = { name: 'dedupe_leads', version: 3, toolId: 'tl_1', sourcePageId: 'pg_1' };

  it('returns parsed JSON output on exit 0', () => {
    const shaped = shapeToolRunResult(meta, {
      success: true, stdout: '{"kept":12,"dropped":3}\n', stderr: '', exitCode: 0, truncated: false,
    });
    expect(shaped).toEqual({ success: true, tool: 'dedupe_leads@v3', output: { kept: 12, dropped: 3 } });
  });

  it('returns plain text output when stdout is not JSON, with stderr kept as a tail', () => {
    const shaped = shapeToolRunResult(meta, {
      success: true, stdout: 'done\n', stderr: 'warning: slow\n', exitCode: 0, truncated: true,
    });
    expect(shaped).toEqual({
      success: true, tool: 'dedupe_leads@v3', output: 'done', stderr: 'warning: slow', truncated: true,
    });
  });

  it('given the source page was deleted, should say to publish from a new CODE page instead of reading the old one', () => {
    const shaped = shapeToolRunResult({ ...meta, sourcePageId: null }, {
      success: true, stdout: '', stderr: 'boom', exitCode: 1, truncated: false,
    }) as unknown as { fix: string };
    expect(shaped.fix).toMatch(/source page was deleted/);
    expect(shaped.fix).toMatch(/sourcePageId/);
    expect(shaped.fix).not.toMatch(/Read the source page/);
  });

  it('reports a non-zero exit as a tool failure with stderr, the source page and how to fix it', () => {
    const shaped = shapeToolRunResult(meta, {
      success: true, stdout: 'partial', stderr: 'Traceback...\nKeyError: email', exitCode: 1, truncated: false,
    });
    expect(shaped).toMatchObject({
      success: false,
      tool: 'dedupe_leads@v3',
      exitCode: 1,
      error: 'dedupe_leads v3 exited with code 1',
      stderr: 'Traceback...\nKeyError: email',
      stdout: 'partial',
      sourcePageId: 'pg_1',
    });
    // The running version's page, so a fix after a rollback is not published from another page.
    expect((shaped as unknown as { fix: string }).fix).toContain('update_tool({ toolId: "tl_1", sourcePageId: "pg_1", republish: true })');
  });

  it('keeps the account relay summary on success and on a non-zero exit', () => {
    const accounts = { requests: 3, byAccount: [], approvalsRequired: [] };
    expect(shapeToolRunResult(meta, {
      success: true, stdout: 'ok', stderr: '', exitCode: 0, truncated: false, accounts,
    })).toEqual({ success: true, tool: 'dedupe_leads@v3', output: 'ok', accounts });
    expect(shapeToolRunResult(meta, {
      success: true, stdout: '', stderr: 'boom', exitCode: 1, truncated: false, accounts,
    })).toMatchObject({ success: false, exitCode: 1, accounts });
  });

  it('passes a runner refusal through, naming the tool', () => {
    const shaped = shapeToolRunResult(meta, { success: false, error: 'Sandbox is busy', retryAfter: 5 });
    expect(shaped).toEqual({ success: false, tool: 'dedupe_leads@v3', error: 'Sandbox is busy', retryAfter: 5 });
  });

  it('keeps only the tail of very long stderr', () => {
    const shaped = shapeToolRunResult(meta, {
      success: true, stdout: '', stderr: 'x'.repeat(10_000) + 'END', exitCode: 2, truncated: false,
    }) as unknown as { stderr: string };
    expect(shaped.stderr.length).toBeLessThanOrEqual(4_100);
    expect(shaped.stderr.endsWith('END')).toBe(true);
  });
});

describe('describeToolsBackedByPage', () => {
  it('is null for a page that backs no tool', () => {
    expect(describeToolsBackedByPage([])).toBeNull();
  });

  it('tells the reader to call the tool instead of copying the script, and how edits take effect', () => {
    const result = describeToolsBackedByPage([{ id: 'tl_1', name: 'dedupe_leads', currentVersion: 2, enabled: true }]);
    expect(result?.savedAsTools).toEqual([{ toolId: 'tl_1', callAs: 'tool__dedupe_leads', version: 2, enabled: true }]);
    expect(result?.note).toMatch(/saved as tool__dedupe_leads: if your tools include it, call that tool/);
    expect(result?.note).toMatch(/cannot run code|leaves it out/);
    expect(result?.note).toMatch(/republish: true/);
  });

  it('does not tell the reader to call a disabled tool', () => {
    const result = describeToolsBackedByPage([{ id: 'tl_1', name: 'dedupe_leads', currentVersion: 1, enabled: false }]);
    expect(result?.note).not.toMatch(/call that tool/);
  });

  it('does not send the reader to a drive tool that a personal tool of the same name shadows', () => {
    const result = describeToolsBackedByPage([{ id: 'tl_d', name: 'dedupe_leads', currentVersion: 1, enabled: true, shadowed: true }]);
    expect(result?.savedAsTools[0]).toMatchObject({ toolId: 'tl_d', shadowed: true });
    expect(result?.note).not.toMatch(/call that tool/);
    expect(result?.note).toMatch(/your own tool of the same name/);
  });
});

describe('validateToolAccounts', () => {
  it('accepts 1 to 5 distinct account ids', () => {
    expect(validateToolAccounts(['acct_1'])).toEqual({ valid: true });
    expect(validateToolAccounts(['a', 'b', 'c', 'd', 'e'])).toEqual({ valid: true });
  });

  it('refuses an empty list (omit it, or pass null to clear), more than 5, duplicates and bad ids', () => {
    expect(validateToolAccounts([]).valid).toBe(false);
    expect(validateToolAccounts(['a', 'b', 'c', 'd', 'e', 'f']).valid).toBe(false);
    expect(validateToolAccounts(['a', 'a']).valid).toBe(false);
    expect(validateToolAccounts(['']).valid).toBe(false);
    expect(validateToolAccounts(['x'.repeat(65)]).valid).toBe(false);
  });
});
