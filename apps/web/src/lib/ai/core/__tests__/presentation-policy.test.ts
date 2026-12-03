import { describe, expect, it } from 'vitest';
import { filterToolsForPresentation } from '../presentation-policy';
import { createExecuteTool } from '../../tools/execute-tool';
import { z } from 'zod';
import type { Tool } from 'ai';

describe('page presentation tool admission', () => {
  const tools: Record<string, Tool> = Object.fromEntries([
    'show_page', 'open_page_in_tab', 'open_page_pane', 'list_panes', 'close_pane', 'read_page',
  ].map((name) => [name, { inputSchema: z.object({}), execute: () => ({ name }) }]));

  it('changes the tools for the same conversation with the sending host', async () => {
    const grid = filterToolsForPresentation(tools, { grid: { workspaceId: 'workspace', nodeId: 'source' } });
    const chat = filterToolsForPresentation(tools, { grid: null });
    expect(Object.keys(grid)).toEqual(Object.keys(tools));
    expect(Object.keys(chat)).toEqual(['show_page', 'open_page_in_tab', 'read_page']);
    expect(Object.keys(filterToolsForPresentation(tools, null))).toEqual(['read_page']);
    const execute = createExecuteTool(chat).execute!;
    const options = { toolCallId: 'call', messages: [] };
    expect(await execute({ tool_name: 'open_page_pane', parameters: {} }, options)).toHaveProperty('error');
    expect(await execute({ tool_name: 'show_page', parameters: {} }, options)).toEqual({ name: 'show_page' });
  });
});
