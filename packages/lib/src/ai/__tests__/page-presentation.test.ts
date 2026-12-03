import { expect, it } from 'vitest';
import { presentationActions } from '../page-presentation';

it('delivers direct and deferred actions once per call and ignores previews and legacy pane acknowledgments', () => {
  const tab = { presentation: 'tab', pageId: 'page' };
  const parts = [
    { type: 'tool-open_page_in_tab', state: 'output-available', toolCallId: 'tab', output: tab },
    { type: 'tool-execute_tool', input: { tool_name: 'open_page_pane' }, state: 'output-available', toolCallId: 'pane',
      output: { presentation: 'pane', workspaceId: 'workspace', nodeId: 'pane', placement: 'existing' } },
    { type: 'tool-open_page_pane', state: 'output-available', toolCallId: 'old', output: { opened: true, pageId: 'page' } },
    { type: 'tool-show_page', state: 'output-available', toolCallId: 'show', output: { presentation: 'preview', pageId: 'page' } },
    { type: 'tool-something_else', state: 'output-available', toolCallId: 'wrong', output: tab },
  ];
  const first = presentationActions(parts, new Set());
  expect(first.actions).toEqual([tab, { presentation: 'pane', workspaceId: 'workspace', nodeId: 'pane', placement: 'existing' }]);
  expect(presentationActions(parts, first.delivered).actions).toEqual([]);
});
