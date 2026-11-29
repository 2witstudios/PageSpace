import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { isOwnMessage, withRemoteAuthor } from '../message-author';
import type { ConversationMessage } from '../message-types';

const said = (overrides: Partial<ConversationMessage> = {}): ConversationMessage => ({
  id: 'm1',
  role: 'user',
  parts: [{ type: 'text', text: 'Thanks' }],
  ...overrides,
}) as ConversationMessage;

describe('isOwnMessage', () => {
  test('a stored message by the viewer', () => {
    assert({
      given: 'a user message whose author id is the viewer',
      should: 'be the viewer’s own',
      actual: isOwnMessage(said({ userId: 'u-me' }), 'u-me'),
      expected: true,
    });
  });

  test('a stored message by someone else', () => {
    assert({
      given: 'a user message whose author id is another account (a collaborator, or an agent writing as a user)',
      should: 'not be the viewer’s own, whatever the name says',
      actual: isOwnMessage(said({ userId: 'u-ada', userName: 'Me' }), 'u-me'),
      expected: false,
    });
  });

  test('a turn composed in this tab', () => {
    assert({
      given: 'a user message with no author field at all (the optimistic send this tab just made)',
      should: 'be the viewer’s own',
      actual: isOwnMessage(said(), 'u-me'),
      expected: true,
    });
  });

  test('an author that no longer exists', () => {
    assert({
      given: 'a stored user message whose author id is null (the account was deleted)',
      should: 'not be the viewer’s own',
      actual: isOwnMessage(said({ userId: null }), 'u-me'),
      expected: false,
    });
  });

  test('the viewer is not known yet', () => {
    assert({
      given: 'a stored message by someone and no signed-in viewer id',
      should: 'not claim it as the viewer’s',
      actual: isOwnMessage(said({ userId: 'u-ada' }), undefined),
      expected: false,
    });
  });

  test('a reply', () => {
    assert({
      given: 'an assistant message',
      should: 'never be the viewer’s own message',
      actual: isOwnMessage(said({ role: 'assistant' }), 'u-me'),
      expected: false,
    });
  });
});

describe('withRemoteAuthor', () => {
  const broadcast: ConversationMessage = { id: 'm2', role: 'user', parts: [{ type: 'text', text: 'Hi' }] };
  const named: ConversationMessage = { ...broadcast, userName: 'Ada L.' };

  test('a collaborator’s broadcast send', () => {
    assert({
      given: 'a user message broadcast by another tab, with who triggered it',
      should: 'carry that author’s id and name, so the thread can tell it is not the viewer’s',
      actual: withRemoteAuthor(broadcast, { userId: 'u-ada', displayName: 'Ada' }),
      expected: { ...broadcast, userId: 'u-ada', userName: 'Ada' },
    });
  });

  test('a broadcast that already names its author', () => {
    assert({
      given: 'a broadcast message that already has a userName',
      should: 'keep that name and still stamp the id',
      actual: withRemoteAuthor(named, { userId: 'u-ada', displayName: 'Ada' }),
      expected: { ...broadcast, userName: 'Ada L.', userId: 'u-ada' },
    });
  });
});
