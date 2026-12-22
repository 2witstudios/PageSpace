import { beforeEach, describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { isOwnMessage, withRemoteAuthor } from '../message-author';
import { forgetComposedHere, noteComposedHere } from '@/imago/retained/stores/conversationMessages/composedHere';
import type { ConversationMessage } from '../message-types';

const said = (overrides: Partial<ConversationMessage> = {}): ConversationMessage => ({
  id: 'm1',
  role: 'user',
  parts: [{ type: 'text', text: 'Thanks' }],
  ...overrides,
}) as ConversationMessage;

describe('isOwnMessage', () => {
  beforeEach(forgetComposedHere);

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
    noteComposedHere('m1');
    assert({
      given: 'a user message with no author field that this tab sent (its optimistic send)',
      should: 'be the viewer’s own',
      actual: isOwnMessage(said(), 'u-me'),
      expected: true,
    });
  });

  test('a message with no author that this tab did not send', () => {
    assert({
      given: 'a confirmed user message with no author field, from an event this tab did not send',
      should: 'not be presumed the viewer’s',
      actual: isOwnMessage(said(), 'u-me'),
      expected: false,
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
      given: 'a stored message by someone, while auth is still loading (no viewer id)',
      should: 'not call it someone else’s yet, so the viewer’s own words never flash under a stranger’s name',
      actual: isOwnMessage(said({ userId: 'u-ada' }), undefined),
      expected: true,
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
      expected: { ...broadcast, userId: 'u-ada', userName: 'Ada', userAccountType: undefined },
    });
  });

  test('a broadcast whose message claims another name', () => {
    assert({
      given: 'a broadcast message carrying a userName of its own (client-supplied)',
      should: 'name the sender the server says sent it',
      actual: withRemoteAuthor(named, { userId: 'u-ada', displayName: 'Ada' }),
      expected: { ...broadcast, userName: 'Ada', userId: 'u-ada', userAccountType: undefined },
    });
  });

  test('a broadcast whose message claims an account type', () => {
    const claimed: ConversationMessage = { ...broadcast, userAccountType: 'human' };
    assert({
      given: 'a broadcast message carrying a userAccountType of its own, from a sender the server does not mark',
      should: 'drop the claimed account type',
      actual: withRemoteAuthor(claimed, { userId: 'u-ada', displayName: 'Ada' }).userAccountType,
      expected: undefined,
    });
  });

  test('an agent’s broadcast send', () => {
    assert({
      given: 'a broadcast whose sender is an agent account',
      should: 'mark it an agent author, so it gets its AgentBadge live',
      actual: withRemoteAuthor(broadcast, { userId: 'agent-1', displayName: 'Support', accountType: 'agent' }),
      expected: { ...broadcast, userId: 'agent-1', userName: 'Support', userAccountType: 'agent' },
    });
  });
});
