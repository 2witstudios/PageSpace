/** Finding chats on no page in a bundle's SQL, without taking a text in it for SQL. */
import { describe, expect, it } from 'vitest';
import { buildInsert, countChatsOnNoPage } from '../lib/migration-utils';

const COLUMNS = ['id', 'title', 'type', 'contextId', 'isShared', 'rev', 'settings'];
const chat = (type: string, title: string | null = 'x') => ({ id: 'c', title, type, contextId: null, isShared: false, rev: 3, settings: { a: "it's (1, 2)" } });
const chats = (...rows: ReturnType<typeof chat>[]) => buildInsert('conversations', COLUMNS, rows, ['id']);
const message = (content: string) => buildInsert('messages', ['id', 'content'], [{ id: 'm', content }]);

describe('countChatsOnNoPage', () => {
  it('should count them in every statement', () => {
    expect(countChatsOnNoPage(['BEGIN;', chats(chat('page'), chat('global'), chat('client')), message('y'), chats(chat('global', null)), 'COMMIT;'].join('\n'))).toBe(2);
  });

  it('should find none where there are none, or no chats at all', () => {
    expect(countChatsOnNoPage(chats(chat('page')))).toBe(0);
    expect(countChatsOnNoPage(message('y'))).toBe(0);
    expect(countChatsOnNoPage('')).toBe(0);
  });

  it.each(["global", "it's 'global', NULL)", "'", "''", "'); \n--", '), (', 'a VALUES b ON CONFLICT c;'])('should not be misled by the title %s', (title) => {
    expect(countChatsOnNoPage(chats(chat('page', title), chat('page')))).toBe(0);
    expect(countChatsOnNoPage(chats(chat('page', title), chat('global', title)))).toBe(1);
  });

  it('should not take a message that holds such a statement for one', () => {
    expect(countChatsOnNoPage(message(chats(chat('global'))) + chats(chat('page')))).toBe(0);
  });
});
