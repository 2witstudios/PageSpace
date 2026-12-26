/** The move as a step of an upgrade, against a real Postgres. Requires DATABASE_URL. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { db, pool } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { agentWakeups } from '@pagespace/db/schema/agent-wakeups';
import { conversationCompactions } from '@pagespace/db/schema/ai-compaction';
import { aiStreamSessions } from '@pagespace/db/schema/ai-streams';
import { conversations, messages } from '@pagespace/db/schema/conversations';
import { factories } from '@pagespace/db/test/factories';
import { closePool, createTestDb, runMigrations, truncateAll, type TestDb } from './setup';
import { chatsToMove } from '../chats-to-move';
import { moveChatsOnUpgrade } from '../move-chats-on-upgrade';
import { runMove } from '../move-global-conversations';

const KEY = 'test-encryption-key-32-chars-minimum-required-length';
const MINUTE = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const NO_WAIT = { waitMs: 0, pollMs: 10 };
let testDb: TestDb;

beforeAll(async () => {
  testDb = createTestDb();
  await runMigrations(testDb);
});
beforeEach(async () => {
  process.env.ENCRYPTION_KEY = KEY;
  await truncateAll(testDb);
  for (const method of ['log', 'error', 'warn'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterAll(async () => {
  vi.restoreAllMocks();
  await closePool();
  await pool.end();
});

/** A person without a Home drive or Imago page, and a chat last written in `quietFor` ago. */
async function chat(quietFor: number): Promise<{ id: string; userId: string }> {
  const { id: userId } = await factories.createUser();
  const at = ago(quietFor);
  const [row] = await db.insert(conversations).values({ userId, type: 'global', title: 'x', createdAt: at, updatedAt: at, lastMessageAt: at }).returning();
  await db.insert(messages).values({ conversationId: row.id, userId, role: 'user', content: 'x', createdAt: at });
  return { id: row.id, userId };
}
const typeOf = async (id: string) => (await db.select().from(conversations).where(eq(conversations.id, id)))[0].type;
const reply = ({ id, userId }: { id: string; userId: string }, startedAt: Date, lastHeartbeatAt: Date) =>
  db.insert(aiStreamSessions).values({ messageId: createId(), channelId: 'c', conversationId: id, userId, startedAt, lastHeartbeatAt });

describe('moving chats during an upgrade', () => {
  it('should do nothing on an install without such chats, and need no key for it', async () => {
    delete process.env.ENCRYPTION_KEY;
    expect(await moveChatsOnUpgrade(NO_WAIT)).toBeNull();
    await chat(MINUTE * 60);
    await expect(moveChatsOnUpgrade(NO_WAIT)).rejects.toThrow('ENCRYPTION_KEY');
  });

  it('should move a chat that a person at the keyboard would leave as recent', async () => {
    const { id } = await chat(3 * MINUTE);
    expect(await runMove({})).toMatchObject({ skipped: { recent: 1 } });
    expect(await moveChatsOnUpgrade(NO_WAIT)).toBeNull();
    expect(await typeOf(id)).toBe('page');
  });

  it('should not wait for what a stopped app left behind', async () => {
    const [cut, storing, firing] = [await chat(9 * MINUTE), await chat(9 * MINUTE), await chat(9 * MINUTE)];
    await reply(cut, ago(9 * MINUTE), ago(3 * MINUTE));
    await db.insert(messages).values({ conversationId: storing.id, role: 'assistant', content: '', status: 'streaming', createdAt: ago(3 * MINUTE) });
    await db.insert(agentWakeups).values({ userId: firing.userId, conversationId: firing.id, kind: 'at', prompt: 'x', status: 'firing', claimedAt: ago(3 * MINUTE) });
    expect(await runMove({})).toMatchObject({ done: 0, left: 3 });
    expect(await moveChatsOnUpgrade(NO_WAIT)).toBeNull();
    const [wakeup] = await db.select().from(agentWakeups);
    expect(wakeup.agentPageId).not.toBeNull();
  });

  it.each([
    ['is running', ago(9 * MINUTE), ago(20_000)],
    ['is so long that its heartbeat has ended', ago(70 * MINUTE), ago(10 * MINUTE)],
  ])('should stop, with counts only, for a reply that %s', async (_name, started, beat) => {
    const [busy, quiet] = [await chat(80 * MINUTE), await chat(80 * MINUTE)];
    await reply(busy, started, beat);
    const why = await moveChatsOnUpgrade(NO_WAIT);
    expect(why).toMatch(/^1 chat\(s\) are left \(failed 0, replying 1, /);
    expect(why).not.toContain(busy.id);
    expect([await typeOf(busy.id), await typeOf(quiet.id)]).toEqual(['global', 'page']);
  });

  it('should stop when a chat or message is missing afterwards', async () => {
    const [one, two] = [await chat(80 * MINUTE), await chat(80 * MINUTE)];
    let first = true;
    vi.mocked(console.log).mockImplementation((line: unknown) => {
      // While the first person's chat is being reported, the second person's message disappears.
      if (first && String(line).startsWith('  user ')) { first = false; gone = db.delete(messages).where(eq(messages.conversationId, String(line).includes(one.userId) ? two.id : one.id)).then(() => undefined); }
    });
    let gone: Promise<undefined> | undefined;
    expect(await moveChatsOnUpgrade(NO_WAIT)).toMatch(/^there are fewer chats or messages than before \(2 and 2 before, 2 and 1 after\)/);
    await gone;
  });

  it('should tell beforehand whether there is anything to move, once the release asks for it', async () => {
    const [on, off] = [{ onUpgrade: true, before: null }, { onUpgrade: false, before: null }];
    expect(await chatsToMove(on)).toBe(false);
    await chat(80 * MINUTE);
    expect([await chatsToMove(on), await chatsToMove(off), await chatsToMove()]).toEqual([true, false, false]);
  });

  it('should wait for a chat in use and then move it', async () => {
    const busy = await chat(80 * MINUTE);
    await reply(busy, ago(MINUTE), ago(1_000));
    setTimeout(() => void db.delete(aiStreamSessions).then(() => undefined), 400);
    expect(await moveChatsOnUpgrade({ waitMs: 20_000, pollMs: 100 })).toBeNull();
    expect(await typeOf(busy.id)).toBe('page');
  });

  describe('with a summary of the old kind on a chat in a drive, which is locked', () => {
    async function locked() {
      const { id: userId } = await factories.createUser();
      const { id: driveId } = await factories.createDrive(userId);
      const [{ id }] = await db.insert(conversations).values({ userId, type: 'client', contextId: driveId }).returning();
      await db.insert(conversationCompactions).values({ conversationId: id, source: 'global', summary: 'x' });
      const holder = await pool.connect();
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE', [id]);
      const free = async () => { await holder.query('ROLLBACK'); holder.release(); };
      return { id, free };
    }

    it('should wait until the chat is free, and then remove it', async () => {
      const { free } = await locked();
      const freed = new Promise((resolve) => setTimeout(resolve, 400)).then(free);
      expect(await moveChatsOnUpgrade({ waitMs: 20_000, pollMs: 100 })).toBeNull();
      await freed;
      expect(await db.select().from(conversationCompactions)).toEqual([]);
    });

    it('should stop, with counts only, when the time is up', async () => {
      const { id, free } = await locked();
      const why = await moveChatsOnUpgrade(NO_WAIT);
      await free();
      expect(why).toMatch(/^0 chat\(s\) and 1 other\(s\) with a summary of the old kind are left \(failed 0, .*locked 1\)/);
      expect(why).not.toContain(id);
    });
  });
});
