import { beforeEach, describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import type { UIMessage } from 'ai';
import { applyConfirmedMessage } from '../applyConfirmedMessage';
import { applyRemoteUserMessage } from '../applyRemoteUserMessage';
import { replayPendingMutations } from '../replayPendingMutations';
import { isOwnMessage, withRemoteAuthor } from '@/imago/retained/components/ai/shared/chat/message-author';
import { forgetComposedHere, noteComposedHere, wasComposedHere } from '../composedHere';
import { useConversationMessagesStore } from '@/imago/retained/stores/useConversationMessagesStore';

type Authored = UIMessage & { userId?: string | null; userName?: string | null; userAccountType?: string | null };

const sent = { id: 'm1', role: 'user', parts: [{ type: 'text', text: 'Hi all' }] } as UIMessage;
/** What a `conversation:message_created` from an emitter that carries no author looks like. */
const confirmedWithoutAuthor = { ...sent, parts: [{ type: 'text', text: 'Hi all' }] } as UIMessage;
const authorOf = (message: UIMessage | undefined) => {
  const { userId, userName, userAccountType } = (message ?? {}) as Authored;
  return { userId, userName, userAccountType };
};

describe('a collaborator’s message confirmed without an author', () => {
  beforeEach(forgetComposedHere);

  test('the broadcast landed first', () => {
    const stamped = applyRemoteUserMessage({}, {
      conversationId: 'c1',
      message: withRemoteAuthor(sent, { userId: 'u-ada', displayName: 'Ada', accountType: 'agent' }),
    });
    const confirmed = applyConfirmedMessage(stamped, { conversationId: 'c1', message: confirmedWithoutAuthor });
    const message = confirmed.c1?.messages[0];

    assert({
      given: 'Ada’s broadcast stamped with her id, then a confirmed copy of it that names no author',
      should: 'keep Ada as its author, so it never renders as the viewer’s own',
      actual: { author: authorOf(message), own: isOwnMessage(message as Authored, 'u-me') },
      expected: { author: { userId: 'u-ada', userName: 'Ada', userAccountType: 'agent' }, own: false },
    });
  });

  test('the confirmed event landed first', () => {
    const confirmed = applyConfirmedMessage({}, { conversationId: 'c1', message: confirmedWithoutAuthor });
    const message = confirmed.c1?.messages[0];

    assert({
      given: 'a confirmed message with no author that this tab never sent (the broadcast then no-ops on its id)',
      should: 'not render as the viewer’s own',
      actual: isOwnMessage(message as Authored, 'u-me'),
      expected: false,
    });
  });

  test('a confirmed copy that names its author', () => {
    const stamped = applyRemoteUserMessage({}, { conversationId: 'c1', message: withRemoteAuthor(sent, { userId: 'u-ada', displayName: 'Ada' }) });
    const confirmed = applyConfirmedMessage(stamped, {
      conversationId: 'c1',
      message: { ...sent, userId: 'u-ada', userName: 'Ada Lovelace' } as Authored,
    });

    assert({
      given: 'a confirmed copy from the server that carries the author',
      should: 'take the server’s',
      actual: authorOf(confirmed.c1?.messages[0]),
      expected: { userId: 'u-ada', userName: 'Ada Lovelace', userAccountType: undefined },
    });
  });

  test('a confirmed copy that names the same author by id only', () => {
    const stamped = applyRemoteUserMessage({}, {
      conversationId: 'c1',
      message: withRemoteAuthor(sent, { userId: 'u-ada', displayName: 'Ada', accountType: 'agent' }),
    });
    const confirmed = applyConfirmedMessage(stamped, { conversationId: 'c1', message: { ...sent, userId: 'u-ada' } as Authored });

    assert({
      given: 'an edit’s event that carries the author’s id but not their name or account type',
      should: 'keep the cached name and account type',
      actual: authorOf(confirmed.c1?.messages[0]),
      expected: { userId: 'u-ada', userName: 'Ada', userAccountType: 'agent' },
    });
  });

  test('a confirmed copy that names a different author', () => {
    const stamped = applyRemoteUserMessage({}, { conversationId: 'c1', message: withRemoteAuthor(sent, { userId: 'u-ada', displayName: 'Ada' }) });
    const confirmed = applyConfirmedMessage(stamped, { conversationId: 'c1', message: { ...sent, userId: 'u-grace' } as Authored });

    assert({
      given: 'a confirmed copy whose author id differs from the cached one',
      should: 'take the server’s author whole, not mix in the cached name',
      actual: authorOf(confirmed.c1?.messages[0]),
      expected: { userId: 'u-grace', userName: undefined, userAccountType: undefined },
    });
  });

  test('replayed over a load', () => {
    const final = { ...sent, parts: [{ type: 'text', text: 'Hi all, final' }] } as UIMessage;
    const replayed = replayPendingMutations(
      [{ ...sent, userId: 'u-ada', userName: 'Ada' } as Authored],
      [{ type: 'confirmedMessage', message: final }],
    );

    assert({
      given: 'a loaded message with its author, and a pending confirmation of it with none',
      should: 'take the confirmation’s content and keep the loaded author',
      actual: { parts: replayed[0]?.parts, author: authorOf(replayed[0]) },
      expected: { parts: final.parts, author: { userId: 'u-ada', userName: 'Ada', userAccountType: undefined } },
    });
  });
});

describe('the viewer’s own send', () => {
  beforeEach(forgetComposedHere);

  test('every send enters by addOptimisticSend', () => {
    useConversationMessagesStore.getState().addOptimisticSend('c1', { ...sent, id: 'mine' } as UIMessage);

    assert({
      given: 'a send this tab made',
      should: 'be recorded as composed here, so it is the viewer’s before the server names its author',
      actual: [wasComposedHere('mine'), isOwnMessage({ id: 'mine', role: 'user' }, 'u-me')],
      expected: [true, true],
    });
  });

  test('the record is bounded', () => {
    for (let index = 0; index <= 500; index += 1) noteComposedHere(`m-${index}`);

    assert({
      given: 'a tab that has sent 501 messages',
      should: 'forget only the oldest',
      actual: [wasComposedHere('m-0'), wasComposedHere('m-1'), wasComposedHere('m-500')],
      expected: [false, true, true],
    });
  });
});
