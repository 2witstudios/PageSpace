// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { SANDBOX_GIT_TOOL_NAMES } from '@/imago/retained-adapters/tool-metadata';
import { renderToolContent } from '../registry';

vi.mock('@/imago/retained/hooks/usePageNavigation', () => ({ usePageNavigation: () => ({ navigateToPage: vi.fn() }) }));

type Fields = Record<string, unknown>;

const show = (toolName: string, input: Fields | null, output: Fields) => {
  const { container } = render(<>{renderToolContent({ toolName, parsedInput: input, parsedOutput: output, output })}</>);
  return { container, text: container.textContent ?? '' };
};

describe('git and gh', () => {
  const ran = (stdout: string, more: Fields = {}) => ({ success: true, stdout, stderr: '', exitCode: 0, truncated: false, ...more });

  it.each(SANDBOX_GIT_TOOL_NAMES)('%s shows what it was asked and what it printed', (toolName) => {
    const card = show(toolName, { repo: 'acme/site' }, ran('the output'));
    expect(card.text).toContain('acme/site');
    expect(card.text).toContain('the output');
    expect(card.text).not.toContain('Updated');
  });

  it('colours a patch, and does not take its headers for changes', () => {
    const { container } = show('git_diff', {}, ran('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n'));
    const row = (text: string) => [...container.querySelectorAll('div')].find((el) => el.childElementCount === 0 && el.textContent === text);
    expect(row('+new')?.className).toContain('green');
    expect(row('-old')?.className).toContain('red');
    expect(row('+++ b/x')?.className).not.toContain('green');
  });

  it('lists pull requests as links', () => {
    const { container } = show('gh_pr_list', { repo: 'a/b' }, ran(JSON.stringify([{ number: 7, title: 'Fix it', state: 'OPEN', url: 'https://github.com/a/b/pull/7' }, { number: 8, title: 'Bad', url: 'javascript:alert(1)' }])));
    const links = [...container.querySelectorAll('a')];
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://github.com/a/b/pull/7']);
    expect(links[0].textContent).toBe('#7 Fix it');
    expect(container.textContent).toContain('#8 Bad');
  });

  it('given a command that failed, shows its exit code and why', () => {
    const { text } = show('git_push', {}, ran('', { stderr: 'rejected: non-fast-forward', exitCode: 1 }));
    expect(text).toContain('Exit code 1');
    expect(text).toContain('rejected: non-fast-forward');
  });

  it('given a refusal, shows it', () => {
    const { text } = show('gh_pr_view', { number: 1 }, { success: false, error: 'GitHub found no pull request 1.' });
    expect(text).toContain('Failed');
    expect(text).toContain('GitHub found no pull request 1.');
  });

  it('hides a login in an address and a key it printed, and leaves code alone', () => {
    const key = `ghp_${'a1B2'.repeat(10)}`;
    const { text } = show('git_remote_add', { name: 'origin', url: 'https://me:hunter2@github.com/a/b.git' }, ran(`origin https://me:hunter2@github.com/a/b.git\n${key}\nconst token: string = read();`, { stderr: 'to https://x:hunter2@github.com' }));
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain(key);
    expect(text).toContain('@github.com/a/b.git');
    expect(text).toContain('const token: string = read();');
  });

  const patch = [
    'commit 1a2b', 'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1 @@', '-old code', '+new code',
    'diff --git a/.env b/.env', '--- a/.env', '+++ b/.env', '@@ -1,2 +1,2 @@', ' NAME=site', '-GREETING=hunter2', '+GREETING=hunter3', '+-- hunter4',
    'commit 3c4d', 'diff --git a/z.ts b/z.ts', '@@ -1 +1 @@', '+last code', '',
  ].join('\n');

  it.each(['git_diff', 'git_show', 'gh_pr_diff'])('%s shows only how much of a secret file changed, and every other file whole', (toolName) => {
    const { text } = show(toolName, {}, ran(patch));
    expect(text).not.toMatch(/hunter\d|NAME=site/);
    expect(text).toContain('Secrets hidden: 2 lines added, 1 line removed');
    for (const kept of ['-old code', '+new code', 'commit 3c4d', '+last code']) expect(text).toContain(kept);
  });

  it('knows a secret file that was renamed, added or has spaces in its path', () => {
    for (const header of ['diff --git a/x.txt b/.env.local', 'diff --git a/my files/.env b/my files/.env', 'diff --cc .env', 'diff --git a/x b/x\n--- /dev/null\n+++ b/certs/server.key']) {
      expect(show('git_diff', {}, ran(`${header}\n@@ -0,0 +1 @@\n+hunter2\n`)).text).not.toContain('hunter2');
    }
  });

  it('shows none of a secret file asked for by name', () => {
    expect(show('git_blame', { path: '.env' }, ran('1a2b (Ann) GREETING=hunter2')).text).not.toContain('hunter2');
    expect(show('git_show', { ref: 'HEAD:.env' }, ran('GREETING=hunter2')).text).not.toContain('hunter2');
    expect(show('git_blame', { path: 'a.ts' }, ran('1a2b (Ann) code')).text).toContain('1a2b (Ann) code');
  });

  it('masks JSON value by value, so a list stays a list', () => {
    const { container } = show('gh_search', {}, ran(JSON.stringify([{ title: 'Read -----BEGIN PRIVATE KEY----- files', url: 'https://github.com/a/b/issues/1' }, { title: 'Second', url: 'https://github.com/a/b/issues/2', token: 'hunter2' }])));
    expect(container.querySelectorAll('a')).toHaveLength(2);
    expect(container.textContent).toContain('files');
  });

  it('hides a secret given as an argument', () => {
    expect(show('gh_workflow_run', { workflow: 'deploy.yml', inputs: { apiKey: 'hunter2', region: 'eu' } }, ran('')).text).toMatch(/redacted[\s\S]*eu/);
  });
});

describe('a name and its value in two fields', () => {
  it.each([['git_config', 'key', 'http.proxyPassword'], ['some_tool', 'name', 'DB_PASSWORD']])('%s hides the value and keeps the name', (toolName, field, name) => {
    const { text } = show(toolName, { [field]: name, value: 'correcthorse' }, { success: true, stdout: '', stderr: '', exitCode: 0, [field]: name, value: 'correcthorse' });
    expect(text).toContain(name);
    expect(text).not.toContain('correcthorse');
  });

  it('keeps an ordinary pair', () => {
    const { text } = show('git_config', { key: 'user.name', value: 'Ann' }, { success: true, stdout: '', stderr: '', exitCode: 0 });
    expect(text).toContain('user.name');
    expect(text).toContain('Ann');
  });
});

describe('a tool with no card of its own', () => {
  it('shows what it was asked and what it returned, not only that it worked', () => {
    const { text } = show('some_new_tool', { targetId: 'abc' }, { success: true, message: 'ok', itemsChanged: 3 });
    expect(text).toContain('Target idabc');
    expect(text).toContain('Items changed3');
  });

  it('given a plain-text result the parser could not read, shows the text', () => {
    const { container } = render(<>{renderToolContent({ toolName: 'some_new_tool', parsedInput: null, parsedOutput: null, output: 'All done here' })}</>);
    expect(container.textContent).toContain('All done here');
  });

  it('hides secrets in what it was asked, returned and said', () => {
    const { text } = show('github__call', { headers: { Authorization: 'Bearer hunter2hunter2', Accept: 'json' }, url: 'https://api.example.com/x?access_token=hunter2&page=3' }, { success: true, message: 'password: hunter2', data: { clientSecret: 'hunter2', id: 7 } });
    expect(text).not.toContain('hunter2');
    for (const kept of ['Accept', 'json', 'page=3', 'api.example.com', '"id": 7']) expect(text).toContain(kept);
  });

  it('hides secrets in a result of an unknown shape, and in an error', () => {
    expect(show('some_new_tool', null, { rows: [{ token: 'hunter2' }] }).text).not.toContain('hunter2');
    const { container } = render(<>{renderToolContent({ toolName: 'some_new_tool', parsedInput: null, parsedOutput: null, output: null, error: 'GET https://x/?token=hunter2 failed' })}{renderToolContent({ toolName: 'some_new_tool', parsedInput: { title: 'password=hunter2' }, parsedOutput: null, output: null, error: 'No' })}</>);
    expect(container.textContent).toContain('failed');
    expect(container.textContent).not.toContain('hunter2');
  });

  it.each([
    ['browser_type', { ref: 'e1', text: 'hunter2' }],
    ['mcp__playwright__browser_type', { ref: 'e1', text: 'hunter2' }],
    ['send_shell', { keystrokes: 'hunter2\n' }],
    ['mcp__other__read_shell', {}],
    ['mcp__playwright__browser_fill_form', { fields: 'hunter2' }],
  ])('%s shows nothing that may have been typed', (toolName, input) => {
    expect(show(toolName, input, { success: true, output: 'hunter2', snapshot: 'hunter2' }).text).not.toContain('hunter2');
  });

  it('given no result yet, shows nothing', () => {
    expect(renderToolContent({ toolName: 'some_new_tool', parsedInput: { a: 1 }, parsedOutput: null, output: undefined })).toBeNull();
  });
});

describe('a tool whose result only confirms it', () => {
  it.each([
    ['create_drive', 'context'], ['update_drive_context', 'context'], ['create_command', 'description'], ['update_command', 'description'], ['create_tool', 'description'],
    ['update_tool', 'description'], ['schedule_wakeup', 'prompt'], ['watch', 'prompt'], ['set_calendar_trigger', 'prompt'], ['set_task_trigger', 'prompt'],
  ])('%s shows its %s, without a secret in it', (toolName, field) => {
    const { text } = show(toolName, { [field]: 'Ship on Friday with token=hunter2' }, { success: true });
    expect(text).toContain('Ship on Friday');
    expect(text).not.toContain('hunter2');
  });

  it('shows the text that was saved', () => {
    expect(show('update_drive_context', { context: 'We ship on Fridays' }, { success: true }).text).toContain('We ship on Fridays');
    expect(show('update_drive_context', { context: 'We ship on Fridays' }, { success: false, error: 'No' }).text).not.toContain('Fridays');
  });
});
