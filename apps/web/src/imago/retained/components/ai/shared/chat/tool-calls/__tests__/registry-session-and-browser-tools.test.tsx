// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { hideFieldValues } from '../browser-tool-renderers';
import { renderToolContent } from '../registry';

vi.mock('@/imago/retained/hooks/usePageNavigation', () => ({ usePageNavigation: () => ({ navigateToPage: vi.fn() }) }));

type Fields = Record<string, unknown>;

const show = (toolName: string, input: Fields | null, output: Fields) => {
  const { container } = render(<>{renderToolContent({ toolName, parsedInput: input, parsedOutput: output, output })}</>);
  return { container, text: container.textContent ?? '', html: container.innerHTML };
};

const environment = { id: 'env_1', label: 'staging' };
const page = { tabId: 't1', url: 'https://example.com/', title: 'Example' };
const S = 'correcthorse';

describe('sessions, shells and panes', () => {
  it.each<[string, Fields | null, Fields, string[]]>([
    ['list_sessions', null, { success: true, workspaceId: 'w', name: 'Launch', workers: [{ name: 'Builder', agent: { title: 'Coder' }, isCaller: false }], shells: [{ name: 'dev', environment }], otherWorkspaces: [{ name: 'Old', workers: [] }], sharedWorkspaces: [] }, ['Launch', 'Builder — Coder', 'dev — staging', 'Old']],
    ['list_sessions', null, { success: true }, ['This conversation has no session yet.']],
    ['spawn_session', { name: 'Builder', prompt: 'Build the page' }, { success: true, name: 'Builder', reply: 'Done it', toolSurfaceWarnings: ['No sandbox'] }, ['Builder', 'Build the page', 'Done it', 'No sandbox']],
    ['send_session', { input: 'Try again' }, { success: true, accepted: true }, ['Try again']],
    ['read_session', null, { success: true, name: 'Builder', messages: [{ role: 'user', content: 'Go' }, { role: 'assistant', content: 'On it', pending: true }] }, ['User:\nGo', 'Agent (still writing):\nOn it']],
    ['kill_session', null, { success: true }, ['Stopped']],
    ['spawn_shell', null, { success: true, name: 'Shell 1', environment }, ['Shell 1', 'On staging']],
    ['send_shell', { keystrokes: 'npm test\n' }, { success: true, environment }, ['Shell on staging', 'Typed into the shell and pressed Enter. The text is hidden']],
    ['send_shell', { keystrokes: 'y' }, { success: true }, ['Typed into the shell. The text is hidden']],
    ['send_shell', { keystrokes: '\x03' }, { success: true }, ['Pressed Ctrl-C.']],
    ['read_shell', null, { success: true, name: 'Shell 1', live: false, output: '\x1b[32mok\x1b[0m\r\nDONE_0' }, ['Shell 1 (not running)', 'ok\nDONE_0']],
    ['kill_shell', null, { success: true, killed: false }, ['already closed']],
    ['resize_pane', { nodeId: 'n', size: 0.4 }, { success: true, changed: true }, ['40%']],
    ['move_pane', { nodeId: 'n', toParentId: 'r', toIndex: 0 }, { success: true, changed: true }, ['position 1']],
    ['close_pane', { nodeId: 'n' }, { success: true, changed: true }, ['Closed a pane']],
    ['arrange_panes', { nodeIds: ['a', 'b'] }, { success: true, changed: false }, ['Nothing changed.']],
    ['close_pane', { nodeId: 'n' }, { success: false, error: 'That pane is gone.' }, ['That pane is gone.']],
  ])('%s says what was done', (toolName, input, output, expected) => {
    const { text } = show(toolName, input, output);
    for (const part of expected) expect(text).toContain(part);
  });

  it('list_panes draws the tree in order', () => {
    const { text } = show('list_panes', null, {
      success: true,
      nodes: [
        { nodeId: 'p2', nodeType: 'pane', parentId: 's', position: 1, kind: 'terminal', name: 'dev', fraction: null },
        { nodeId: 'p1', nodeType: 'pane', parentId: 's', position: 0, kind: 'page', name: 'Plan', fraction: 0.6 },
        { nodeId: 'r', nodeType: 'root', parentId: null, position: 0, axis: 'row' },
        { nodeId: 's', nodeType: 'split', parentId: 'r', position: 0, axis: 'column', fraction: null },
      ],
    });
    expect(text).toContain('Side by side\n  Stacked\n    Page: Plan (60%)\n    Terminal: dev');
  });
});

describe('browser', () => {
  it.each<[string, Fields, Fields, string[]]>([
    ['browser_navigate', { url: page.url }, { success: true, page }, ['Opened a page', 'Example', page.url]],
    ['browser_click', { ref: 'e12' }, { success: true, page }, ['Clicked e12', 'Example']],
    ['browser_type', { ref: 'e1', text: 'hello', submit: true }, { success: true, page }, ['Typed into e1 and pressed Enter. The text is hidden', 'Example']],
    ['browser_read', {}, { success: true, page, snapshot: '- heading "Hi"', truncated: false }, ['Example', '- heading "Hi"']],
    ['browser_tabs', { action: 'open' }, { success: true, tabs: [page], activeTabId: 't1' }, ['Opened a tab', 'Example', 'current']],
    ['browser_navigate', { url: 'http://10.0.0.1' }, { success: false, error: 'That address is private.' }, ['That address is private.', 'http://10.0.0.1']],
  ])('%s says what was done', (toolName, input, output, expected) => {
    const { text } = show(toolName, input, output);
    for (const part of expected) expect(text).toContain(part);
  });

  it('shows a screenshot, and says when it was not kept', () => {
    const { container } = show('browser_screenshot', {}, { success: true, page, mediaType: 'image/jpeg', imageBase64: 'AAAA' });
    expect(container.querySelector('img')?.getAttribute('alt')).toBe('Screenshot of Example');
    expect(show('browser_screenshot', {}, { success: true, page }).text).toContain('The image was not kept.');
  });

  it('makes no link of an address that is not a web page', () => {
    expect(show('browser_navigate', {}, { success: true, page: { ...page, url: 'javascript:alert(1)' } }).container.querySelector('a')).toBeNull();
  });
});

describe('what may be a password', () => {
  it.each<[string, Fields, Fields]>([
    ['browser_type', { ref: 'e1', text: S }, { success: true, page }],
    ['browser_type', { ref: 'e1', text: S }, { success: false, error: 'No such element.', typed: S }],
    ['browser_type', { ref: 'e1', text: S }, { success: true }],
    ['send_shell', { keystrokes: `${S}\n` }, { success: true, environment }],
    ['send_shell', { keystrokes: S }, { success: false, error: 'The shell is closed.', typed: S }],
    ['browser_read', {}, { success: true, page, snapshot: `- textbox "Password" [active] [ref=e5]: ${S}` }],
    ['read_shell', {}, { success: true, output: `$ mysql -u root -p${S}\r\nDB_PASS\x1b[1mWORD=${S}` }],
    ['spawn_session', { prompt: `DB_PASSWORD=${S}` }, { success: true, name: 'a', reply: `DB_PASSWORD=${S}` }],
    ['send_session', { input: `DB_PASSWORD=${S}` }, { success: true, reply: `DB_PASSWORD=${S}` }],
    ['read_session', {}, { success: true, messages: [{ role: 'user', content: `DB_PASSWORD=${S}` }] }],
    ['browser_navigate', {}, { success: true, page: { ...page, url: `https://x.dev/?access_token=${S}` } }],
    ['browser_tabs', {}, { success: true, tabs: [{ ...page, title: `password=${S}` }] }],
  ])('%s does not show it', (toolName, input, output) => {
    expect(show(toolName, input, output).html).not.toContain(S);
  });

  it('hides the value of every form field in a page snapshot, and keeps the rest', () => {
    const snapshot = [
      '- heading "Sign in" [level=1] [ref=e2]',
      `- textbox "Password" [ref=e3]: ${S}`,
      `- 'textbox "Pass: word" [ref=e4]': ${S}`,
      `- textbox [ref=e5]: "${S}"`,
      '- textbox "Name" [ref=e6]:',
      '  - /placeholder: Your name',
      `  - text: ${S}`,
      '- text: after',
      '- textbox "Empty" [ref=e7]',
      '- combobox "Color" [ref=e8]:',
      '  - option "Red" [selected]',
    ].join('\n');
    expect(hideFieldValues(snapshot)).toBe([
      '- heading "Sign in" [level=1] [ref=e2]',
      '- textbox "Password" [ref=e3]: [hidden]',
      `- 'textbox "Pass: word" [ref=e4]': [hidden]`,
      '- textbox [ref=e5]: [hidden]',
      '- textbox "Name" [ref=e6]:',
      '  - /placeholder: Your name',
      '  - text: [hidden]',
      '- text: after',
      '- textbox "Empty" [ref=e7]',
      '- combobox "Color" [ref=e8]:',
      '  - option "Red" [selected]',
    ].join('\n'));
  });
});
