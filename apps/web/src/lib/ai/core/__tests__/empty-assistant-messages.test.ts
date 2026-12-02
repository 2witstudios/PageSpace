import { describe, it } from 'vitest';
import type { ModelMessage } from 'ai';
import { assert } from '@/test/riteway';
import { withoutEmptyAssistantMessages } from '../empty-assistant-messages';

describe('withoutEmptyAssistantMessages', () => {
  it('drops assistant messages with empty string, empty array, blank text, or reasoning-only content', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '' },
      { role: 'assistant', content: '   \n\t ' },
      { role: 'assistant', content: [] },
      { role: 'assistant', content: [{ type: 'text', text: '  ' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'considering next step' }] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'considering next step' },
          { type: 'text', text: '   ' },
        ],
      },
    ];
    assert({
      given: 'assistant messages carrying no visible text and no tool calls',
      should: 'drop all of them and keep only the user message',
      actual: withoutEmptyAssistantMessages(messages),
      expected: [{ role: 'user', content: 'hi' }],
    });
  });

  it('keeps assistant messages that carry visible text or tool calls alongside reasoning', () => {
    const withText: ModelMessage = {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'thinking' },
        { type: 'text', text: 'Done.' },
      ],
    };
    const withTool: ModelMessage = {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'thinking' },
        { type: 'tool-call', toolCallId: 'c1', toolName: 'read_page', input: {} },
      ],
    };
    const toolResult: ModelMessage = {
      role: 'tool',
      content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'read_page', output: { type: 'text', value: 'ok' } }],
    };
    const messages: ModelMessage[] = [{ role: 'user', content: 'hi' }, withTool, toolResult, withText];
    assert({
      given: 'assistant messages with tool calls or non-empty text alongside reasoning',
      should: 'preserve the sequence unchanged',
      actual: withoutEmptyAssistantMessages(messages),
      expected: messages,
    });
  });
});
