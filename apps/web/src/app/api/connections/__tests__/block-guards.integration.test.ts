/**
 * Who may change a BLOCKED connection, against a real Postgres (#2989), with real sessions, CSRF
 * tokens and row locks. The first block stands: only the person who placed it can lift it, and no
 * concurrent accept, reject, delete or insert can remove or overwrite it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@pagespace/db/db';
import { and, eq, inArray, or, sql } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { pendingConnectionInvites } from '@pagespace/db/schema/pending-connection-invites';
import { connections } from '@pagespace/db/schema/social';
import { factories } from '@pagespace/db/test/factories';
import { generateCSRFToken } from '@pagespace/lib/auth/csrf-utils';
import { sessionService } from '@pagespace/lib/auth/session-service';
import { COOKIE_CONFIG } from '@/lib/auth/cookie-config';
import { blockUser, CONNECTION_CHANGE_REFUSED, unblockUser } from '@/lib/repositories/user-block-repository';
import { connectionInviteRepository } from '@/lib/repositories/connection-invite-repository';
import { consumeAllInvitesForEmail, consumeAnyInviteIfPresent } from '@/lib/auth/native-invite-acceptance';
import { createInviteToken } from '@pagespace/lib/auth/invite-token';
import { ensureTestDb } from '@/test/ensure-test-db';
import { GET, POST as requestConnection } from '../route';
import { DELETE as removeConnection, PATCH } from '../[connectionId]/route';
import { DELETE as unblockRoute, POST as blockRoute } from '../../users/[userId]/block/route';

const { createNotification, markConnectionRequestActioned } = vi.hoisted(() => ({
  createNotification: vi.fn(),
  markConnectionRequestActioned: vi.fn(),
}));
vi.mock('@pagespace/lib/notifications/notifications', () => ({ createNotification, markConnectionRequestActioned }));

// Every case makes real sessions and waits on real locks; leave room for a loaded machine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const APP_ORIGIN = 'http://localhost:3000';
type Person = { id: string; headers: Record<string, string> };
type Action = 'accept' | 'reject' | 'block' | 'unblock';
type Row = typeof connections.$inferSelect;

const seeded: string[] = [];
let alice: Person;
let bob: Person;

const person = async (): Promise<Person> => {
  const user = await factories.createUser({ emailVerified: new Date() });
  seeded.push(user.id);
  const token = await sessionService.createSession({ userId: user.id, type: 'user', scopes: ['*'], expiresInMs: 3_600_000, authentication: null });
  const claims = await sessionService.validateSession(token);
  if (!claims) throw new Error('no session');
  return {
    id: user.id,
    headers: {
      cookie: `${COOKIE_CONFIG.session.name}=${token}`,
      origin: APP_ORIGIN,
      'content-type': 'application/json',
      'x-csrf-token': generateCSRFToken(claims.sessionId),
    },
  };
};

const request = (who: Person, method: string, body?: unknown) =>
  new Request(APP_ORIGIN, { method, headers: who.headers, body: body === undefined ? undefined : JSON.stringify(body) });
const act = (who: Person, connectionId: string, action: Action) =>
  PATCH(request(who, 'PATCH', { action }), { params: Promise.resolve({ connectionId }) });
const remove = (who: Person, connectionId: string) =>
  removeConnection(request(who, 'DELETE'), { params: Promise.resolve({ connectionId }) });
const block = (who: Person, target: Person) =>
  blockRoute(request(who, 'POST'), { params: Promise.resolve({ userId: target.id }) });
const unblock = (who: Person, target: Person) =>
  unblockRoute(request(who, 'DELETE'), { params: Promise.resolve({ userId: target.id }) });
const list = async (who: Person, status: string) => {
  const res = await GET(new Request(`${APP_ORIGIN}/api/connections?status=${status}`, { headers: who.headers }));
  return ((await res.json()) as { connections: { id: string }[] }).connections.map((c) => c.id);
};

const ofPair = () =>
  or(
    and(eq(connections.user1Id, alice.id), eq(connections.user2Id, bob.id)),
    and(eq(connections.user1Id, bob.id), eq(connections.user2Id, alice.id)),
  );
const rows = (): Promise<Row[]> => db.select().from(connections).where(ofPair());

type Direction = 'sorted' | 'reversed';
const values = (row: Partial<typeof connections.$inferInsert> = {}, direction: Direction = 'sorted') => {
  const [low, high] = [alice.id, bob.id].sort();
  const [user1Id, user2Id] = direction === 'sorted' ? [low, high] : [high, low];
  return { user1Id, user2Id, requestedBy: bob.id, status: 'PENDING' as const, ...row };
};
const seed = async (row: Partial<typeof connections.$inferInsert> = {}, direction: Direction = 'sorted'): Promise<Row> => {
  const [created] = await db.insert(connections).values(values(row, direction)).returning();
  return created;
};
const blockedByAlice = () => ({ status: 'BLOCKED' as const, blockedBy: alice.id, blockedAt: new Date('2026-01-01T00:00:00Z') });

/** Backends waiting on a lock the given backend holds. */
const waitersOn = async (holderPid: number): Promise<number> => {
  const result = await db.execute(
    sql`select count(*)::int as n from pg_stat_activity where ${holderPid}::int = any(pg_blocking_pids(pid))`,
  );
  return Number((result.rows[0] as { n: number }).n);
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/** Run `contender` while `first` holds its row lock, and commit `first` only once the contender waits on it. */
const racing = async <T>(first: (tx: Tx) => Promise<unknown>, contender: () => Promise<T>): Promise<T> => {
  let pending: Promise<T> | undefined;
  await db.transaction(async (tx) => {
    await first(tx);
    const holder = await tx.execute(sql`select pg_backend_pid() as pid`);
    const holderPid = Number((holder.rows[0] as { pid: number }).pid);
    pending = contender();
    pending.catch(() => undefined);
    await vi.waitFor(async () => expect(await waitersOn(holderPid)).toBeGreaterThan(0), { timeout: 5000, interval: 10 });
  });
  if (!pending) throw new Error('contender never started');
  return pending;
};

const expectRefusal = async (res: Response) => {
  expect(res.status).toBe(409);
  expect(await res.json()).toEqual({ error: CONNECTION_CHANGE_REFUSED });
};

beforeAll(async () => {
  process.env.WEB_APP_URL = APP_ORIGIN;
  await ensureTestDb();
});
afterAll(async () => {
  if (seeded.length > 0) await db.delete(users).where(inArray(users.id, seeded));
});
beforeEach(async () => {
  vi.clearAllMocks();
  alice = await person();
  bob = await person();
});

describe('the person who was blocked', () => {
  const attempts: [string, (row: Row) => Promise<Response>][] = [
    ['PATCH accept', (row) => act(bob, row.id, 'accept')],
    ['PATCH reject', (row) => act(bob, row.id, 'reject')],
    ['PATCH block', (row) => act(bob, row.id, 'block')],
    ['PATCH unblock', (row) => act(bob, row.id, 'unblock')],
    ['DELETE the connection', (row) => remove(bob, row.id)],
    ['POST a block', () => block(bob, alice)],
  ];

  describe.each(['sorted', 'reversed'] as const)('with the pair stored %s', (direction) => {
    // Whoever sent the original request must not change the answer.
    describe.each(['blocker', 'blocked person'] as const)('and requested by the %s', (requester) => {
      it.each(attempts)('%s is refused with 409 and changes nothing', async (_name, attempt) => {
        const requestedBy = requester === 'blocker' ? alice.id : bob.id;
        const before = await seed({ ...blockedByAlice(), requestedBy }, direction);
        await expectRefusal(await attempt(before));
        expect(await rows()).toEqual([before]);
        expect(createNotification).not.toHaveBeenCalled();
      });
    });

    it('cannot replace the block with a new request', async () => {
      const before = await seed(blockedByAlice(), direction);
      const res = await requestConnection(request(bob, 'POST', { targetUserId: alice.id }));
      expect(res.status).toBe(400);
      expect(await rows()).toEqual([before]);
    });
  });

  it('gets the same 404 from DELETE the block as when there is no block at all', async () => {
    const without = await unblock(bob, alice);
    const before = await seed(blockedByAlice());
    const withBlock = await unblock(bob, alice);
    expect([without.status, withBlock.status]).toEqual([404, 404]);
    expect(await withBlock.json()).toEqual(await without.json());
    expect(await rows()).toEqual([before]);
  });

  it('cannot accept an older request stored beside the block', async () => {
    const pending = await seed({ requestedBy: alice.id });
    const blocked = await seed(blockedByAlice(), 'reversed');
    await expectRefusal(await act(bob, pending.id, 'accept'));
    expect(await rows()).toEqual(expect.arrayContaining([pending, blocked]));
  });

  it('does not see the row in their list; the blocker does', async () => {
    const row = await seed(blockedByAlice());
    expect(await list(bob, 'BLOCKED')).toEqual([]);
    expect(await list(alice, 'BLOCKED')).toEqual([row.id]);
  });
});

describe('the person who placed the block', () => {
  it.each([
    ['PATCH block', (row: Row) => act(alice, row.id, 'block')],
    ['POST a block', () => block(alice, bob)],
  ])('blocking again with %s succeeds and changes nothing', async (_name, again) => {
    const before = await seed(blockedByAlice());
    expect((await again(before)).status).toBe(200);
    expect(await rows()).toEqual([before]);
  });

  it.each([
    ['PATCH unblock', (row: Row) => act(alice, row.id, 'unblock')],
    ['DELETE the connection', (row: Row) => remove(alice, row.id)],
    ['DELETE the block', () => unblock(alice, bob)],
  ])('can lift it with %s', async (_name, lift) => {
    const row = await seed(blockedByAlice());
    expect((await lift(row)).status).toBe(200);
    expect(await rows()).toEqual([]);
  });
});

describe('ordinary changes still work', () => {
  it('accepts, rejects, removes and blocks', async () => {
    const pending = await seed();
    expect((await act(alice, pending.id, 'accept')).status).toBe(200);
    expect(await rows()).toMatchObject([{ status: 'ACCEPTED' }]);
    expect(await list(bob, 'ACCEPTED')).toEqual([pending.id]);

    const res = await act(alice, pending.id, 'block');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { connection: Row }).connection).toMatchObject({ id: pending.id, status: 'BLOCKED', blockedBy: alice.id });
    expect((await act(alice, pending.id, 'unblock')).status).toBe(200);

    expect((await act(alice, (await seed()).id, 'reject')).status).toBe(200);
    expect(await rows()).toEqual([]);

    expect((await remove(bob, (await seed({ status: 'ACCEPTED' })).id)).status).toBe(200);
    expect(await rows()).toEqual([]);
  });

  it('blocks a person with no connection, and says so when there is no block to lift', async () => {
    expect((await unblock(alice, bob)).status).toBe(404);
    expect((await block(alice, bob)).status).toBe(200);
    expect(await rows()).toMatchObject([{ status: 'BLOCKED', blockedBy: alice.id }]);
  });
});

describe('races against a block', () => {
  const placeBlock = (row: Row, by: Person) => (tx: Tx) =>
    tx.update(connections).set({ status: 'BLOCKED', blockedBy: by.id, blockedAt: new Date() }).where(eq(connections.id, row.id));

  it.each([
    ['accept', 'PENDING', (row: Row) => act(bob, row.id, 'accept')],
    ['reject', 'PENDING', (row: Row) => act(bob, row.id, 'reject')],
    ['PATCH block', 'ACCEPTED', (row: Row) => act(bob, row.id, 'block')],
    ['POST block', 'ACCEPTED', () => block(bob, alice)],
    ['delete', 'ACCEPTED', (row: Row) => remove(bob, row.id)],
  ] as const)('%s, having read the row before the block landed, cannot undo it', async (_name, status, attempt) => {
    const row = await seed({ status, requestedBy: alice.id });
    await expectRefusal(await racing(placeBlock(row, alice), () => attempt(row)));
    expect(await rows()).toMatchObject([{ id: row.id, status: 'BLOCKED', blockedBy: alice.id }]);
    expect(createNotification).not.toHaveBeenCalled();
    expect(markConnectionRequestActioned).not.toHaveBeenCalled();
  });

  it('a block lands over an accept that commits first', async () => {
    const row = await seed({ requestedBy: alice.id });
    const res = await racing(
      (tx) => tx.update(connections).set({ status: 'ACCEPTED' }).where(eq(connections.id, row.id)),
      () => act(alice, row.id, 'block'),
    );
    expect(res.status).toBe(200);
    expect(await rows()).toMatchObject([{ id: row.id, status: 'BLOCKED', blockedBy: alice.id }]);
  });

  it('a block lands when the row it read is deleted first', async () => {
    const row = await seed({ status: 'ACCEPTED' });
    const res = await racing(
      (tx) => tx.delete(connections).where(eq(connections.id, row.id)),
      () => act(alice, row.id, 'block'),
    );
    expect(res.status).toBe(200);
    expect(await rows()).toMatchObject([{ status: 'BLOCKED', blockedBy: alice.id }]);
  });

  it('a block lands when a connection request is inserted first, whoever blocks', async () => {
    for (const [blocker, target] of [[alice, bob], [bob, alice]]) {
      await db.delete(connections).where(ofPair());
      const res = await racing(
        (tx) => tx.insert(connections).values(values({ requestedBy: target.id })),
        () => block(blocker, target),
      );
      expect(res.status).toBe(200);
      expect(await rows()).toMatchObject([{ status: 'BLOCKED', blockedBy: blocker.id }]);
    }
  });

  it('a block is refused, not reported as placed, when the other person’s is inserted first', async () => {
    for (const [first, second] of [[alice, bob], [bob, alice]]) {
      await db.delete(connections).where(ofPair());
      await expectRefusal(
        await racing(
          (tx) => tx.insert(connections).values(values({ status: 'BLOCKED', blockedBy: first.id, requestedBy: first.id })),
          () => block(second, first),
        ),
      );
      expect(await rows()).toMatchObject([{ status: 'BLOCKED', blockedBy: first.id }]);
    }
  });

  it('two people blocking each other at once leave one block, and only its owner is told it worked', async () => {
    for (let i = 0; i < 10; i++) {
      await db.delete(connections).where(ofPair());
      const [a, b] = await Promise.all([blockUser(alice.id, bob.id), blockUser(bob.id, alice.id)]);
      const stored = await rows();
      expect(stored).toHaveLength(1);
      expect([a.blocked, b.blocked].filter(Boolean)).toHaveLength(1);
      expect(stored[0].blockedBy).toBe(a.blocked ? alice.id : bob.id);
      expect(await unblockUser(a.blocked ? bob.id : alice.id, a.blocked ? alice.id : bob.id)).toBe(false);
    }
  });
});

describe('inserting a connection beside an existing row', () => {
  const pendingInvite = async (from: Person, to: Person) => {
    const { token, tokenHash } = createInviteToken({ now: new Date(), expiryMinutes: 60 });
    const email = `${to.id}@example.com`;
    const [invite] = await db
      .insert(pendingConnectionInvites)
      .values({ tokenHash, email, invitedBy: from.id, expiresAt: new Date(Date.now() + 3_600_000) })
      .returning();
    return { token, email, invite };
  };
  const consumedAt = async (id: string) => {
    const [row] = await db.select().from(pendingConnectionInvites).where(eq(pendingConnectionInvites.id, id));
    return row.consumedAt;
  };
  const consume = (inviteId: string, from: Person, to: Person) =>
    connectionInviteRepository.consumeInviteAndCreateConnection({
      inviteId, invitedBy: from.id, userId: to.id, requestMessage: null, now: new Date(),
    });
  const anyRequest = () => new Request(APP_ORIGIN);
  const user = (who: Person) => ({ id: who.id, suspendedAt: null });

  describe.each(['sorted', 'reversed'] as const)('stored %s', (direction) => {
    // The blocked person invites the blocker, and the blocker's own earlier invite reaches the blocked person.
    describe.each(['blocked person', 'blocker'] as const)('requested by the %s', (requester) => {
      const people = () => (requester === 'blocker' ? { from: alice, to: bob } : { from: bob, to: alice });

      it('POST /api/connections is refused past a block', async () => {
        const { from, to } = people();
        const before = await seed(blockedByAlice(), direction);
        const res = await requestConnection(request(from, 'POST', { targetUserId: to.id }));
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'Cannot send connection request' });
        expect(await rows()).toEqual([before]);
      });

      it('an invite to a member is refused past a block', async () => {
        const { from, to } = people();
        const before = await seed(blockedByAlice(), direction);
        expect(await connectionInviteRepository.findExistingConnection(from.id, to.id)).toMatchObject({ id: before.id, status: 'BLOCKED' });
        expect(await connectionInviteRepository.createDirectConnection({ inviterUserId: from.id, targetUserId: to.id }))
          .toEqual({ ok: false, status: 'BLOCKED' });
        expect(await rows()).toEqual([before]);
      });

      it('consuming an invite is refused past a block and leaves it unconsumed', async () => {
        const { from, to } = people();
        const before = await seed(blockedByAlice(), direction);
        const { invite } = await pendingInvite(from, to);
        expect(await consume(invite.id, from, to)).toEqual({ ok: false, reason: 'TOKEN_NOT_FOUND' });
        expect(await rows()).toEqual([before]);
        expect(await consumedAt(invite.id)).toBeNull();
      });

      it.each([true, false])('sign-in with the invite completes without it (new user: %s)', async (isNewUser) => {
        const { from, to } = people();
        const before = await seed(blockedByAlice(), direction);
        const { token, email } = await pendingInvite(from, to);
        const result = await consumeAnyInviteIfPresent({
          request: anyRequest(), inviteToken: token, user: user(to), isNewUser, email,
        });
        expect(result).toMatchObject({ connectionId: null, inviteError: 'TOKEN_NOT_FOUND' });
        expect(await rows()).toEqual([before]);
        expect(createNotification).not.toHaveBeenCalled();
      });

      it('the after-signup sweep of invites skips it', async () => {
        const { from, to } = people();
        const before = await seed(blockedByAlice(), direction);
        const { email } = await pendingInvite(from, to);
        expect(await consumeAllInvitesForEmail({ request: anyRequest(), email, user: user(to), now: new Date() }))
          .toEqual({ drivesAccepted: 0, pagesAccepted: 0, connectionsCreated: 0 });
        expect(await rows()).toEqual([before]);
      });
    });

    it.each(['PENDING', 'ACCEPTED'] as const)('an invite between people already %s still answers ALREADY_CONNECTED', async (status) => {
      const before = await seed({ status }, direction);
      const { invite } = await pendingInvite(bob, alice);
      expect(await consume(invite.id, bob, alice)).toEqual({ ok: false, reason: 'ALREADY_CONNECTED' });
      expect(await rows()).toEqual([before]);
      expect(await consumedAt(invite.id)).toBeNull();
    });
  });

  it('an invite with no connection yet creates one, once', async () => {
    const { invite } = await pendingInvite(bob, alice);
    expect(await consume(invite.id, bob, alice)).toMatchObject({ ok: true, status: 'PENDING' });
    expect(await consume(invite.id, bob, alice)).toEqual({ ok: false, reason: 'TOKEN_CONSUMED' });
    expect(await rows()).toMatchObject([{ status: 'PENDING', requestedBy: bob.id }]);
  });

  describe('when the block commits first in a race', () => {
    const insertBlock = (tx: Tx) => tx.insert(connections).values(values({ ...blockedByAlice(), requestedBy: alice.id }));
    afterEach(async () => {
      expect(await rows()).toMatchObject([{ status: 'BLOCKED', blockedBy: alice.id }]);
    });

    it('POST /api/connections is refused', async () => {
      const res = await racing(insertBlock, () => requestConnection(request(bob, 'POST', { targetUserId: alice.id })));
      expect(res.status).toBe(400);
      expect(createNotification).not.toHaveBeenCalled();
    });

    it('an invite to a member is refused', async () => {
      expect(await racing(insertBlock, () =>
        connectionInviteRepository.createDirectConnection({ inviterUserId: bob.id, targetUserId: alice.id }),
      )).toEqual({ ok: false, status: 'BLOCKED' });
    });

    it('consuming an invite is refused and leaves it unconsumed', async () => {
      const { invite } = await pendingInvite(bob, alice);
      expect(await racing(insertBlock, () => consume(invite.id, bob, alice))).toEqual({ ok: false, reason: 'TOKEN_NOT_FOUND' });
      expect(await consumedAt(invite.id)).toBeNull();
    });
  });
});
