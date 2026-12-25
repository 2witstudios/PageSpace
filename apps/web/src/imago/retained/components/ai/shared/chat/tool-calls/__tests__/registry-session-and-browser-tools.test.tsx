// @vitest-environment jsdom
import '@/imago/retained/test/setup';
import { describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { hideFieldValues } from '../snapshot-fields';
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

  it('hides a key and a password that the shell wrapped at its last column', () => {
    const { html, text } = show('read_shell', {}, {
      success: true,
      output: `$ echo OPENAI sk-proj-aB1cD2eF3 \n4gH5iJ6kL7mN8oP9 && export DB_PASSWORD=corr \necthorsebattery\n$ ls\nREADME.md \nsrc`,
    });
    expect(html).not.toMatch(/4gH5iJ6|ecthorsebattery/);
    expect(text).toContain('$ ls\nREADME.md \nsrc');
  });

  it('removes the codes that reset colors', () => {
    expect(show('read_shell', {}, { success: true, output: 'a\x1b(B\x1b[mb' }).text).toContain('ab');
  });

  // Real ariaSnapshot({ mode: 'ai' }) output.
  const real = `- generic [active] [ref=e1]:
  - heading "Sign in" [level=1] [ref=e2]
  - table [ref=e3]:
    - rowgroup [ref=e4]:
      - row "Password hunter2pw" [ref=e5]:
        - cell "Password" [ref=e6]
        - cell "hunter2pw" [ref=e7]:
          - textbox [ref=e8]: hunter2pw
  - generic [ref=e9]:
    - 'checkbox "Use code se\\"cret: x" [ref=e10]'
    - text: Use code
    - textbox [ref=e11]: "se\\"cret: x"
  - group "Pin 77" [ref=e14]:
    - generic [ref=e15]:
      - text: Pin
      - textbox [ref=e16]: "77"
    - text: Page 1 of 770
  - textbox "Note" [ref=e17]:
    - paragraph [ref=e18]: richsecret one
    - paragraph [ref=e19]:
      - strong [ref=e20]: richsecret
      - link "linksecret" [ref=e21]:
        - /url: "#"
  - 'textbox "It''s: odd" [ref=e22]':
    - /placeholder: Your name
    - text: placedvalue
  - textbox "Empty" [ref=e23]
  - combobox "Color" [ref=e24]:
    - option "Red" [selected]
    - option "Blue"
  - paragraph [ref=e25]: after`;

  it('hides what every form field holds, also in the names around it, and keeps the rest', () => {
    expect(hideFieldValues(real)).toBe(`- generic [active] [ref=e1]:
  - heading "Sign in" [level=1] [ref=e2]
  - table [ref=e3]:
    - rowgroup [ref=e4]:
      - row "Password [hidden]" [ref=e5]:
        - cell "Password" [ref=e6]
        - cell "[hidden]" [ref=e7]:
          - textbox [ref=e8]: [hidden]
  - generic [ref=e9]:
    - 'checkbox "Use code [hidden]" [ref=e10]'
    - text: Use code
    - textbox [ref=e11]: [hidden]
  - group "Pin [hidden]" [ref=e14]:
    - generic [ref=e15]:
      - text: Pin
      - textbox [ref=e16]: [hidden]
    - text: Page 1 of 770
  - textbox "Note" [ref=e17]:
    - paragraph [ref=e18]: [hidden]
    - paragraph [ref=e19]:
      - strong [ref=e20]: [hidden]
      - link "[hidden]" [ref=e21]:
        - /url: [hidden]
  - 'textbox "It''s: odd" [ref=e22]':
    - /placeholder: Your name
    - text: [hidden]
  - textbox "Empty" [ref=e23]
  - combobox "Color" [ref=e24]:
    - option "Red" [selected]
    - option "Blue"
  - paragraph [ref=e25]: after`);
  });

  it('given a snapshot cut off anywhere, shows no value', () => {
    for (let end = 1; end < real.length; end++) {
      expect(hideFieldValues(real.slice(0, end), true), `cut at ${end}`).not.toMatch(/hunter2|cret: x|richsecret|linksecret|placedvalue/);
    }
    expect(hideFieldValues(real.slice(0, real.indexOf('  - group')), true)).toContain('heading "Sign in"');
  });

  it('stays quick on a full snapshot of fields', () => {
    const started = Date.now();
    hideFieldValues(Array.from({ length: 1_500 }, (_, i) => `- textbox "a" [ref=e${i}]: v${i}xx`).join('\n'));
    hideFieldValues('- "'.repeat(13_000));
    hideFieldValues(`- ${'a:'.repeat(20_000)}`);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

it('given results of an odd shape, still draws a card', () => {
  expect(show('browser_tabs', {}, { success: true, tabs: [null, 'x', { tabId: 7, title: { a: 1 }, url: 3 }] }).text).toContain('Untitled page');
  expect(show('browser_navigate', {}, { success: true, page: { title: 5 } }).text).toContain('Opened a page');
  expect(show('list_panes', {}, { success: true, nodes: [{ nodeId: 'a', parentId: 'gone', nodeType: 'pane', kind: 'page', name: 'Plan' }] }).text).toContain('Page: Plan');
});
