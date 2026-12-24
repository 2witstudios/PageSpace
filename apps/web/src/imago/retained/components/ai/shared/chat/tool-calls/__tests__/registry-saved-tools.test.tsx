/**
 * create_tool / update_tool / delete_tool: a rejected call (an `{ error }` envelope with no
 * `success`, as execute_tool returns for invalid input) must read as a failure, not "Success".
 */
import { describe, expect, it } from 'vitest';
import { isValidElement } from 'react';
import { toolRenderers } from '../registry';

const props = (toolName: string, parsedOutput: Record<string, unknown>) =>
  ({ toolName, parsedInput: {}, parsedOutput, output: parsedOutput }) as Parameters<(typeof toolRenderers)['create_tool']>[0];

const successOf = (node: unknown) =>
  isValidElement(node) ? (node.props as { success?: boolean; errorMessage?: string }) : null;

describe('saved-tool management renderers', () => {
  it.each(['create_tool', 'update_tool', 'delete_tool'])('given %s returned only an error, should show the failure', (name) => {
    const shown = successOf(toolRenderers[name](props(name, { error: 'Invalid input: name is required' })));
    expect(shown).toMatchObject({ success: false, errorMessage: 'Invalid input: name is required' });
  });

  it.each(['create_tool', 'update_tool', 'delete_tool'])('given %s succeeded, should show success', (name) => {
    const shown = successOf(toolRenderers[name](props(name, { success: true, name: 'dedupe', callAs: 'tool__dedupe' })));
    expect(shown).toMatchObject({ success: true });
  });
});
