import type { UIMessage } from 'ai';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { firstConversationFrom, firstNameOf, invitationFrom, progressOf, showsHello } from './first-conversation';

const page = { success: true, id: 'a1', title: 'Quotes', type: 'AI_CHAT', driveId: 'd1' };
const reply = (...parts: unknown[]): UIMessage => ({ id: 'm', role: 'assistant', parts }) as unknown as UIMessage;
const said = reply({ type: 'text', text: 'Hello' });
const asked = { id: 'u', role: 'user', parts: [{ type: 'text', text: 'Hi' }] } as UIMessage;
const made = (over: object = {}) => reply({ type: 'tool-create_page', state: 'output-available', output: page, ...over });

describe('firstConversationFrom()', () => {
  test('what the server says', () => {
    assert({
      given: 'switched off, unreadable, not started, started and finished',
      should: 'read each as its own state',
      actual: [
        { needsOnboarding: true, firstConversation: null }, null,
        { firstConversation: { completed: false, conversationId: null } },
        { firstConversation: { completed: false, conversationId: 'c1' } },
        { firstConversation: { completed: true, conversationId: 'c1' } },
      ].map(firstConversationFrom),
      expected: [
        { status: 'off' }, { status: 'off' }, { status: 'open', conversationId: null }, { status: 'open', conversationId: 'c1' }, { status: 'done' },
      ],
    });
  });
});

describe('progressOf()', () => {
  test('the agent made', () => {
    assert({
      given: 'create_page finished directly, through execute_tool, and with a stored string output',
      should: 'find the agent each time',
      actual: [
        made(),
        reply({ type: 'tool-execute_tool', state: 'output-available', input: { tool_name: 'create_page' }, output: { result: page } }),
        made({ output: JSON.stringify(page) }),
      ].map((message) => progressOf([asked, message]).agent),
      expected: Array(3).fill({ id: 'a1', title: 'Quotes', driveId: 'd1' }),
    });
  });

  test('nothing made', () => {
    assert({
      given: 'a call still running, one that failed, a document, and only words',
      should: 'find no agent, and teach nothing',
      actual: [
        made({ state: 'input-available', output: undefined }),
        made({ output: { success: false, error: 'no' } }),
        made({ output: { ...page, type: 'DOCUMENT' } }),
        said,
      ].map((message) => progressOf([message, said, said, said])),
      expected: Array(4).fill({ agent: null, taught: false }),
    });
  });

  test('the lessons', () => {
    assert({
      given: 'replies before the agent, then the one that makes it and those after',
      should: 'be over at the third reply counting from the agent',
      actual: [[said, said, said, made()], [made(), asked, said], [made(), asked, said, asked, said]].map((messages) => progressOf(messages).taught),
      expected: [false, false, true],
    });
  });
});

describe('showsHello()', () => {
  const base = { section: 'chat', state: { status: 'open', conversationId: null } as const, otherAgent: false, opened: false };
  test('when it takes the chat home', () => {
    assert({
      given: 'a first run not started, then each thing that means it should not show',
      should: 'show only for the first',
      actual: [
        base,
        { ...base, section: 'files' },
        { ...base, otherAgent: true },
        { ...base, opened: true },
        { ...base, state: { status: 'open', conversationId: 'c1' } as const },
        { ...base, state: { status: 'done' } as const },
        { ...base, state: { status: 'loading' } as const },
      ].map(showsHello),
      expected: [true, false, false, false, false, false, false],
    });
  });
});

describe('names', () => {
  test('who to greet, and who invited them', () => {
    assert({
      given: 'a full name, blanks, and invitations with and without a name',
      should: 'use the first name, and leave out what is not there',
      actual: [
        firstNameOf('Sam Rivera'), firstNameOf('  '), firstNameOf(null),
        invitationFrom({ invitation: { invitedBy: ' Dana ' } }), invitationFrom({ invitation: { invitedBy: null } }), invitationFrom({ invitation: null }),
      ],
      expected: ['Sam', null, null, { invitedBy: 'Dana' }, { invitedBy: null }, null],
    });
  });
});
