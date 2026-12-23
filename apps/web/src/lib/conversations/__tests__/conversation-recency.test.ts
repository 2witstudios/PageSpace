import { describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { conversations } from '@pagespace/db/schema/conversations';
import { newestFirst, recencyExpr, sortKeyExpr } from '../conversation-recency';

/** Drizzle drops a column's table name in a single-table select list, but not in ORDER BY. */
const query = drizzle.mock()
  .select({ recency: recencyExpr, sortKey: sortKeyExpr })
  .from(conversations)
  .orderBy(...newestFirst())
  .toSQL().sql.replace(/\s+/g, ' ');
const [selected, ordered] = query.split(' order by ');

describe('conversation recency SQL', () => {
  it('given a selected recency, should still match messages to their own conversation', () => {
    expect(selected.match(/"messages"\."conversationId" = "conversations"\."id"/g)).toHaveLength(2);
    expect(selected).not.toMatch(/[ (]"(conversationId|id|createdAt|isActive|status|lastMessageAt)"/);
  });

  it('given a page of conversations, should select the very key it sorts by, which the next page starts from', () => {
    const sortKey = ordered.slice(0, ordered.indexOf(' desc,'));
    expect(selected).toContain(sortKey);
  });
});
