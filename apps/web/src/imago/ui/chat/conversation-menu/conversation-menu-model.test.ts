import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { conversationMenuGroups, conversationMenuLabel } from './conversation-menu-model';

describe('conversationMenuGroups() (IMX-6.5)', () => {
  test('rename and delete', () => {
    const groups = conversationMenuGroups({ rename: () => undefined, remove: () => undefined });
    assert({
      given: 'a conversation',
      should: 'offer Rename, then Delete in the danger ink, apart',
      actual: groups.map((group) => group.map((entry) => [entry.label, entry.kind === 'action' && entry.danger === true])),
      expected: [[['Rename', false]], [['Delete', true]]],
    });
  });

  test('the header ⋯ is named for the chat', () => {
    assert({
      given: 'the open chat',
      should: 'name its menu "Chat actions"',
      actual: conversationMenuLabel,
      expected: 'Chat actions',
    });
  });
});
