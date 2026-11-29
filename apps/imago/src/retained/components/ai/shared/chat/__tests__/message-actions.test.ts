import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { copyTextFor, messageMenuItems, messageTimeLabel } from '../message-actions';

const every = { canEdit: true, canRetry: true, canUndo: true, canDelete: true } as const;

describe('messageMenuItems', () => {
  test('the viewer’s own message with every action', () => {
    assert({
      given: 'a user message that can be edited, retried, undone from and deleted',
      should: 'offer Copy, Edit, Retry, Undo changes from here, then Delete, in that order',
      actual: messageMenuItems({ role: 'user', ...every }),
      expected: ['copy', 'edit', 'retry', 'undo', 'delete'],
    });
  });

  test('a reply never offers Edit', () => {
    assert({
      given: 'an assistant message with an edit handler',
      should: 'leave Edit out',
      actual: messageMenuItems({ role: 'assistant', ...every }),
      expected: ['copy', 'retry', 'undo', 'delete'],
    });
  });

  test('only what the message supports', () => {
    assert({
      given: 'a user message that can only be edited and deleted',
      should: 'offer Copy, Edit and Delete',
      actual: messageMenuItems({ role: 'user', canEdit: true, canRetry: false, canUndo: false, canDelete: true }),
      expected: ['copy', 'edit', 'delete'],
    });
  });

  test('a read-only message', () => {
    assert({
      given: 'a message with no actions at all',
      should: 'offer no custom menu, so the browser’s own one stays',
      actual: messageMenuItems({ role: 'user', canEdit: false, canRetry: false, canUndo: false, canDelete: false }),
      expected: [],
    });
  });
});

describe('copyTextFor', () => {
  test('a selection inside the message', () => {
    assert({
      given: 'text selected inside this message',
      should: 'copy just the selection',
      actual: copyTextFor({ selected: 'brown fox', inside: true, whole: 'The quick brown fox' }),
      expected: 'brown fox',
    });
  });

  test('a selection elsewhere', () => {
    assert({
      given: 'text selected outside this message',
      should: 'copy the whole message',
      actual: copyTextFor({ selected: 'another reply', inside: false, whole: 'The quick brown fox' }),
      expected: 'The quick brown fox',
    });
  });

  test('nothing selected', () => {
    assert({
      given: 'an empty or whitespace-only selection inside the message',
      should: 'copy the whole message',
      actual: [
        copyTextFor({ selected: '', inside: true, whole: 'The quick brown fox' }),
        copyTextFor({ selected: '  \n', inside: true, whole: 'The quick brown fox' }),
      ],
      expected: ['The quick brown fox', 'The quick brown fox'],
    });
  });
});

describe('messageTimeLabel', () => {
  const at = new Date(2026, 10, 29, 15, 7, 42);
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

  test('a plain message', () => {
    assert({
      given: 'a sent time',
      should: 'say the hour and minute, without seconds',
      actual: { label: messageTimeLabel(at, false), seconds: messageTimeLabel(at, false).includes('42') },
      expected: { label: time, seconds: false },
    });
  });

  test('an edited message', () => {
    assert({
      given: 'a message that was edited',
      should: 'add "· edited" after the time',
      actual: messageTimeLabel(at, true),
      expected: `${time} · edited`,
    });
  });
});
