// @vitest-environment node
/**
 * THE CROSS-WORKSPACE CHAT BIND, against a real Postgres.
 *
 * `agent_workspace_nodes_chat_target_idx` is `UNIQUE (targetId) WHERE
 * targetKind = 'chat'` — keyed on `targetId` ALONE, no `rootId`. One
 * conversation, one node, across the entire table. `validateTree` is handed one
 * workspace's nodes and therefore cannot see a binding another workspace holds,
 * and `authorizePaneScope` deliberately waves the cross-workspace case through
 * when the caller may access the thread on its own footing. So a caller with
 * access to two workspaces could drive a plain unique violation out of Postgres
 * and get a 502 back — a domain refusal reported as a server fault, in a body
 * carrying no `rev` and no `nodes`, so an optimistic client's rebase never fires
 * and its phantom pane stays on screen.
 *
 * Two claims are only true or false against a real database, and both are here:
 *
 *  1. **The pre-flight sees what no workspace-scoped read can.** The mocked
 *     runtime suite next door proves the wiring; this proves the query actually
 *     finds a row in another workspace's rows.
 *  2. **The BACKSTOP matches the constraint Postgres actually names.** The
 *     detector is keyed on the literal string
 *     `agent_workspace_nodes_chat_target_idx`, and no mock can tell you whether
 *     that is what the driver reports for this index — a mock asserting the name
 *     asserts only that the test and the code agree. So the violation is
 *     triggered DIRECTLY here, and the error the database raises is fed to the
 *     real detector.
 *
 * Requires DATABASE_URL → a Postgres with migrations applied. Deliberately does
 * NOT skip when the database is unreachable: a silently-skipping test for a
 * constraint name is indistinguishable from no test at all, which is the hole
 * this file exists to close.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createId } from '@paralleldrive/cuid2';
import { createRequire } from 'node:module';
import { db } from '@pagespace/db/db';
import { eq, inArray } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { agentWorkspaces } from '@pagespace/db/schema/agent-workspaces';
import { conversations } from '@pagespace/db/schema/conversations';
import { rootSeedFor } from '@pagespace/lib/agent-workspaces/workspace-node-commands';
import { factories } from '@pagespace/db/test/factories';
import type { WorkspaceNode } from '@pagespace/lib/agent-workspaces/workspace-node';
import {
  CHAT_TARGET_UNIQUE_INDEX,
  isChatTargetUniqueViolation,
} from '@pagespace/lib/agent-workspaces/workspace-node-chat-binding';
import {
  readChatTargetHolders,
  readDeletedChatTargets,
  readWorkspaceNodeSnapshot,
  writeWorkspaceNodes,
} from '@pagespace/lib/services/agent-workspaces/workspace-node-store';
import { credentialActor } from '@pagespace/lib/permissions/access-actor';

// The realtime hop is not what this file is about, and a successful write here
// must not depend on a socket server being up.
vi.mock('@/lib/websocket/agent-workspace-events', () => ({
  broadcastWorkspaceNodesUpdated: vi.fn(),
}));

const { applyWorkspaceNodeWrite, destroyWorkspaceTree } = await import('../workspace-node-runtime');

/**
 * A SECOND, INDEPENDENT CONNECTION. `db` is one pooled client, so a test that
 * used it for both sides of a row lock would prove nothing (or deadlock against
 * itself). `pg` is resolved through `@pagespace/db`'s own module context — the
 * same physical driver the db package uses.
 */
const requireFromTest = createRequire(import.meta.url);
const requireFromDb = createRequire(requireFromTest.resolve('@pagespace/db/db'));
const { Pool } = requireFromDb('pg') as unknown as {
  Pool: new (config: Record<string, unknown>) => {
    connect(): Promise<{ query(text: string, params?: unknown[]): Promise<unknown>; release(): void }>;
    end(): Promise<void>;
  };
};
const secondConnection = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });

/** Everything this file minted; the owning users cascade the rest away. */
const ownerIds: string[] = [];
let agentPageId = '';
let driveId = '';

async function createWorkspace(): Promise<string> {
  const [row] = await db
    .insert(agentWorkspaces)
    .values({ id: createId(), driveId, ownerId: ownerIds[0] })
    .returning({ id: agentWorkspaces.id });
  return row.id;
}

/**
 * A conversation owned by the acting user. It carries no workspace of its own:
 * membership is the node this suite writes, and there is no column to seed.
 */
async function createConversation(): Promise<string> {
  const id = createId();
  await db.insert(conversations).values({
    id,
    userId: ownerIds[0],
    type: 'page',
    contextId: agentPageId,
    isActive: true,
    updatedAt: new Date(),
  });
  return id;
}

const root: WorkspaceNode = { nodeType: 'root', id: 'root', parentId: null, position: 0, axis: 'row' };

function chatPane(id: string, position: number, conversationId: string): WorkspaceNode {
  return { nodeType: 'pane', id, parentId: 'root', position, target: { kind: 'chat', id: conversationId } };
}

/** Seed a workspace's tree the way the store would have left it. */
async function seedTree(workspaceId: string, nodes: WorkspaceNode[]): Promise<void> {
  await writeWorkspaceNodes(db, { workspaceId, write: { put: nodes, drop: [] } });
}

// FILE-SCOPED, so every describe below builds on the same owner and agent page.
// It used to live inside the first describe, which meant a second one ran with
// no fixtures at all — and after `afterAll` had already deleted the user.
beforeAll(async () => {
  if (!process.env.DATABASE_URL) {
    throw new Error(
      'workspace-node-chat-binding.integration.test.ts requires DATABASE_URL: it asserts a ' +
        'constraint name the database reports, and must fail loudly rather than skip.',
    );
  }
  try {
    await db.select({ id: users.id }).from(users).limit(1);
  } catch (error) {
    throw new Error(
      `workspace-node-chat-binding.integration.test.ts could not reach DATABASE_URL: ${String(error)}`,
    );
  }

  const owner = await factories.createUser();
  ownerIds.push(owner.id);
  const drive = await factories.createDrive(owner.id);
  const agentPage = await factories.createPage(drive.id, { type: 'AI_CHAT', title: 'Binding Agent' });
  driveId = drive.id;
  agentPageId = agentPage.id;
});

afterAll(async () => {
  if (ownerIds.length > 0) {
    await db.delete(users).where(inArray(users.id, ownerIds));
  }
  await secondConnection.end();
});

describe('the liveness read TAKES A ROW LOCK, which is what closes the delete race', () => {
  /**
   * The claim only becomes false-proof because `readDeletedChatTargets` reads
   * `FOR SHARE`. Without the lock it is a plain `SELECT`: the delete's
   * `UPDATE … SET "isActive" = false` can commit between that read and the node
   * write's own commit, and the pane ends up bound to a dead thread.
   *
   * The lock mode is a claim about POSTGRES, so a mock cannot settle it and the
   * conflict table is not evidence that this query takes the lock. It is driven
   * here: hold `readDeletedChatTargets`' transaction open on one connection and
   * watch the soft-delete's real UPDATE sit on a second one until its
   * `lock_timeout` fires.
   */
  it('BLOCKS the soft-delete UPDATE for as long as the reading transaction is open', async () => {
    const conversationId = await createConversation();

    const deleter = await secondConnection.connect();
    let refusal: unknown = null;
    try {
      await db.transaction(async (tx) => {
        // The claim's liveness check, on the transaction that would write the node.
        expect(await readDeletedChatTargets(tx, [conversationId])).toEqual([]);

        // The delete's own statement, on a different connection. It must WAIT.
        await deleter.query("SET lock_timeout = '750ms'");
        await deleter
          .query('UPDATE conversations SET "isActive" = false WHERE id = $1', [conversationId])
          .catch((error: unknown) => {
            refusal = error;
          });
      });
    } finally {
      deleter.release();
    }

    // `lock_timeout` fired, which is only possible if the row was locked.
    expect(refusal).not.toBeNull();
    expect(String((refusal as { message?: string }).message)).toMatch(/lock timeout/i);

    // And the delete really did not land — the thread is still alive.
    const [row] = await db
      .select({ isActive: conversations.isActive })
      .from(conversations)
      .where(eq(conversations.id, conversationId));
    expect(row.isActive).toBe(true);
  });

  it('lets the delete through once that transaction has ENDED — a shared lock, not a permanent one', async () => {
    const conversationId = await createConversation();

    await db.transaction(async (tx) => {
      await readDeletedChatTargets(tx, [conversationId]);
    });

    const deleter = await secondConnection.connect();
    try {
      await deleter.query("SET lock_timeout = '750ms'");
      await deleter.query('UPDATE conversations SET "isActive" = false WHERE id = $1', [conversationId]);
    } finally {
      deleter.release();
    }

    const [row] = await db
      .select({ isActive: conversations.isActive })
      .from(conversations)
      .where(eq(conversations.id, conversationId));
    expect(row.isActive).toBe(false);
  });
});

describe('a conversation already shown by a node in ANOTHER workspace', () => {
  // -------------------------------------------------------------------------
  // 1. The pre-flight — the fact no workspace-scoped read holds
  // -------------------------------------------------------------------------

  it('readChatTargetHolders finds the holder across the whole table, not just one workspace', async () => {
    const workspaceA = await createWorkspace();
    const workspaceB = await createWorkspace();
    const conversationId = await createConversation();
    await seedTree(workspaceA, [root, chatPane('pane-a', 0, conversationId)]);
    await seedTree(workspaceB, [root]);

    // B's own snapshot knows nothing about it — which is exactly why
    // `validateTree`, whose input this is, cannot settle the rule.
    const snapshotB = await readWorkspaceNodeSnapshot(db, workspaceB);
    expect(snapshotB.nodes.map((node) => node.id)).toEqual(['root']);

    const holders = await readChatTargetHolders(db, [conversationId]);
    expect(holders).toEqual([{ rootId: workspaceA, nodeId: 'pane-a', targetId: conversationId }]);
  });

  it('refuses the write with a typed code AND the truth to rebase against — never a 502', async () => {
    const workspaceA = await createWorkspace();
    const workspaceB = await createWorkspace();
    // Owned by the acting user, so the ACL gate passes and the ONLY thing left
    // standing between this write and a raw index violation is the pre-flight.
    const conversationId = await createConversation();
    await seedTree(workspaceA, [root, chatPane('pane-a', 0, conversationId)]);
    await seedTree(workspaceB, [root]);

    const before = await readWorkspaceNodeSnapshot(db, workspaceB);
    const result = await applyWorkspaceNodeWrite({
      workspaceId: workspaceB,
      baseRev: before.rev,
      put: [chatPane('pane-stolen', 0, conversationId)],
      drop: [],
      viewer: credentialActor(ownerIds[0], null),
    });

    expect(result.status).toBe('conflict');
    if (result.status !== 'conflict') return;
    expect(result.code).toBe('target_already_shown');
    expect(result.detail).toContain(conversationId);
    // The rebase body. Without these two the client cannot clear its optimistic
    // pane, which is the actual damage this whole fix is about.
    expect(result.snapshot.rev).toBe(before.rev);
    expect(result.snapshot.nodes.map((node) => node.id)).toEqual(['root']);
    expect(Array.isArray(result.snapshot.targets)).toBe(true);

    // Nothing was written, in either workspace.
    const afterB = await readWorkspaceNodeSnapshot(db, workspaceB);
    expect(afterB.rev).toBe(before.rev);
    expect(afterB.nodes.map((node) => node.id)).toEqual(['root']);
    // Sorted: row order out of Postgres is not a promise, and the claim here is
    // membership — the holder's workspace is untouched — not an ordering.
    const afterA = await readWorkspaceNodeSnapshot(db, workspaceA);
    expect(afterA.nodes.map((node) => node.id).sort()).toEqual(['pane-a', 'root']);
  });

  it('lets an UNCLAIMED conversation through, so the refusal is about the binding and not the kind', async () => {
    const workspaceB = await createWorkspace();
    const conversationId = await createConversation();
    await seedTree(workspaceB, [root]);

    const before = await readWorkspaceNodeSnapshot(db, workspaceB);
    const result = await applyWorkspaceNodeWrite({
      workspaceId: workspaceB,
      baseRev: before.rev,
      put: [chatPane('pane-ok', 0, conversationId)],
      drop: [],
      viewer: credentialActor(ownerIds[0], null),
    });

    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.changed).toBe(true);
    expect(result.snapshot.nodes.map((node) => node.id)).toEqual(['root', 'pane-ok']);
  });

  // -------------------------------------------------------------------------
  // 2. The backstop — the constraint name the DATABASE reports
  // -------------------------------------------------------------------------

  it('the index Postgres raises is the one the detector names', async () => {
    // Triggered DIRECTLY, past the pre-flight, because the TOCTOU window this
    // guards cannot be produced through the funnel by construction: two writers
    // pass the pre-flight concurrently and one loses at the index. What has to
    // be pinned is the identity of that error, and a mock of it proves only that
    // the test and the code agree on a string.
    const workspaceA = await createWorkspace();
    const workspaceB = await createWorkspace();
    const conversationId = await createConversation();
    await seedTree(workspaceA, [root, chatPane('pane-a', 0, conversationId)]);
    await seedTree(workspaceB, [root]);

    const raised = await writeWorkspaceNodes(db, {
      workspaceId: workspaceB,
      write: { put: [chatPane('pane-race', 0, conversationId)], drop: [] },
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(raised).not.toBeNull();
    expect(isChatTargetUniqueViolation(raised)).toBe(true);
  });

  it('ACCEPTS a hand-off within one workspace — the ordering fault the release closed', async () => {
    // THIS TEST USED TO ASSERT THE OPPOSITE, and its own comment asked whoever
    // changed it to say so here. A payload that hands a conversation this
    // workspace already holds to a second node in the same `put` produces a
    // valid tree — one node shows it — so `validateTree` passes and the
    // pre-flight skips it because the target is not being INTRODUCED. But the
    // store's single upsert set the taker before it cleared the holder, and a
    // partial unique index is checked per row rather than at end of statement,
    // so a legal write was refused mid-statement. The old test pinned that
    // refusal as "the behaviour today, not the end state".
    //
    // `writeWorkspaceNodes` now RELEASES the chat bindings of every node it is
    // about to restate before the upsert restates them, so the index never sees
    // the pair. The backstop it used to reach is still there and still tested —
    // by the cross-workspace race above, which is the case no ordering inside
    // one workspace can fix.
    const workspaceId = await createWorkspace();
    const conversationId = await createConversation();
    await seedTree(workspaceId, [
      root,
      chatPane('holder', 0, conversationId),
      { nodeType: 'pane', id: 'taker', parentId: 'root', position: 1, target: null },
    ]);

    const before = await readWorkspaceNodeSnapshot(db, workspaceId);
    const result = await applyWorkspaceNodeWrite({
      workspaceId,
      baseRev: before.rev,
      put: [
        chatPane('taker', 1, conversationId),
        { nodeType: 'pane', id: 'holder', parentId: 'root', position: 0, target: null },
      ],
      drop: [],
      viewer: credentialActor(ownerIds[0], null),
    });

    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;

    const after = await readWorkspaceNodeSnapshot(db, workspaceId);
    const holder = after.nodes.find((node) => node.nodeType === 'pane' && node.target?.id === conversationId);
    expect(holder?.id).toBe('taker');
    // And exactly one node holds it — the rule the index states, still stated.
    expect(
      after.nodes.filter((node) => node.nodeType === 'pane' && node.target?.id === conversationId),
    ).toHaveLength(1);
  });

  it('does NOT claim the single-root index, which raises the very same sqlstate', async () => {
    // The reason the detector matches on the constraint NAME and not on `23505`:
    // this is a structurally broken workspace, and reporting it as "that
    // conversation is shown elsewhere" would send a client rebasing over a fault
    // that has nothing to do with a conversation.
    const workspaceA = await createWorkspace();
    await seedTree(workspaceA, [root]);

    const raised = await writeWorkspaceNodes(db, {
      workspaceId: workspaceA,
      write: {
        put: [{ nodeType: 'root', id: 'root-2', parentId: null, position: 0, axis: 'row' }],
        drop: [],
      },
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(raised).not.toBeNull();
    // Same sqlstate, different index — and the detector says no.
    expect(String(raised)).not.toContain(CHAT_TARGET_UNIQUE_INDEX);
    expect(isChatTargetUniqueViolation(raised)).toBe(false);
  });
});

describe('moving a conversation between nodes that BOTH survive the write', () => {
  /**
   * The store's write order, end to end, for the one shape a delete cannot
   * help with.
   *
   * `writeWorkspaceNodes` deletes before it upserts, which frees whatever a
   * removed node was holding. But a write that hands a conversation from one
   * node to another while KEEPING BOTH has an empty `drop` — so the upsert is
   * the only statement, and a partial unique index is checked as each row is
   * written rather than at end of statement. Without the release step this is a
   * duplicate-key error on a tree that is perfectly valid, and a swap has no row
   * order that avoids it.
   *
   * `packages/db/src/__tests__/agent-workspace-nodes-chat-index.test.ts` pins the
   * index behaviour itself, on raw SQL. This pins that THIS FUNCTION respects
   * it — remove the release from `writeWorkspaceNodes` and these two go red.
   *
   * Found in review of PR #2378 (CodeRabbit).
   */
  it('SWAPS two conversations in one write', async () => {
    const workspaceId = await createWorkspace();
    const convA = await createConversation();
    const convB = await createConversation();
    await seedTree(workspaceId, [root, chatPane('n1', 0, convA), chatPane('n2', 1, convB)]);

    await writeWorkspaceNodes(db, {
      workspaceId,
      write: { put: [chatPane('n1', 0, convB), chatPane('n2', 1, convA)], drop: [] },
    });

    const { nodes } = await readWorkspaceNodeSnapshot(db, workspaceId);
    const bound = nodes
      .filter((node): node is Extract<WorkspaceNode, { nodeType: 'pane' }> => node.nodeType === 'pane')
      .map((node) => [node.id, node.target?.id] as const)
      .sort(([a], [b]) => a.localeCompare(b));

    expect(bound).toEqual([
      ['n1', convB],
      ['n2', convA],
    ]);
  });

  it('hands a conversation to a node that stays, unbinding the one that had it', async () => {
    const workspaceId = await createWorkspace();
    const conv = await createConversation();
    await seedTree(workspaceId, [
      root,
      chatPane('n1', 0, conv),
      { nodeType: 'pane', id: 'n2', parentId: 'root', position: 1, target: null },
    ]);

    await writeWorkspaceNodes(db, {
      workspaceId,
      write: {
        // ORDER MATTERS IN THIS ARRAY, which is why the taker is first. A
        // per-row unique index is satisfied by luck when the releasing node
        // happens to be written before the taking one, and this test passed
        // with the release disabled until the entries were swapped — so as
        // written before, it guarded nothing. Taker first is the order that can
        // only succeed because the release ran.
        put: [
          chatPane('n2', 1, conv),
          { nodeType: 'pane', id: 'n1', parentId: 'root', position: 0, target: null },
        ],
        drop: [],
      },
    });

    const { nodes } = await readWorkspaceNodeSnapshot(db, workspaceId);
    const holder = nodes.find((node) => node.nodeType === 'pane' && node.target?.id === conv);
    expect(holder?.id).toBe('n2');
  });
});

describe('the liveness backstop — a write that introduces a DELETED thread', () => {
  /**
   * The gap `expelConversationFromSession` documents but does not close.
   *
   * A history-delete is two writes on purpose: expel removes the node under the
   * workspace lock, RELEASES it, and only then does `softDeleteConversation`
   * flip `isActive` — the two cannot be one without threading an executor
   * through message deactivation, room kicks and emits. In between, the thread
   * is homeless and still active, which is exactly the state a claim admits. So
   * a concurrent claim passes its own liveness read (taken on the pooled
   * connection, before the lock) and the delete lands on a conversation a node
   * is now holding: a pane bound to a dead thread and a cap slot nobody can
   * reclaim — the outcome the expel-then-delete ORDER was chosen to prevent,
   * reached through concurrency rather than through a crash.
   *
   * The backstop asks the question on the transaction that writes the node, so
   * there is no window left between the asking and the writing.
   */
  it('REFUSES a write that binds a conversation whose history is gone', async () => {
    const workspaceId = await createWorkspace();
    const conversationId = await createConversation();
    await db.update(conversations).set({ isActive: false }).where(eq(conversations.id, conversationId));

    const before = await readWorkspaceNodeSnapshot(db, workspaceId);
    const result = await applyWorkspaceNodeWrite({
      workspaceId,
      baseRev: before.rev,
      put: [
        {
          nodeType: 'pane',
          id: 'p1',
          parentId: rootSeedFor(workspaceId).id,
          position: 0,
          target: { kind: 'chat', id: conversationId },
        },
      ],
      drop: [],
      viewer: credentialActor(ownerIds[0], null),
    });

    expect(result.status).toBe('refused');
    if (result.status !== 'refused') return;
    expect(result.code).toBe('target_deleted');

    // And nothing was written — including the root the seed would have minted.
    const after = await readWorkspaceNodeSnapshot(db, workspaceId);
    expect(after.nodes).toEqual([]);
  });

  it('lets a LIVE conversation through, so the refusal is about liveness and nothing else', async () => {
    const workspaceId = await createWorkspace();
    const conversationId = await createConversation();

    const before = await readWorkspaceNodeSnapshot(db, workspaceId);
    const result = await applyWorkspaceNodeWrite({
      workspaceId,
      baseRev: before.rev,
      put: [
        {
          nodeType: 'pane',
          id: 'p1',
          parentId: rootSeedFor(workspaceId).id,
          position: 0,
          target: { kind: 'chat', id: conversationId },
        },
      ],
      drop: [],
      viewer: credentialActor(ownerIds[0], null),
    });

    expect(result.status).toBe('ok');
  });

  it('does NOT refuse a pane that ALREADY holds the thread — only INTRODUCED bindings are asked', async () => {
    // Containment, and it is load-bearing rather than an optimisation. A thread
    // deleted out from under an open pane must still leave that pane movable,
    // resizable and CLOSABLE — closing is a write that re-sends the node, and a
    // liveness check over the whole payload would make the pane permanent.
    const workspaceId = await createWorkspace();
    const conversationId = await createConversation();
    await seedTree(workspaceId, [root, chatPane('n1', 0, conversationId)]);
    await db.update(conversations).set({ isActive: false }).where(eq(conversations.id, conversationId));

    const before = await readWorkspaceNodeSnapshot(db, workspaceId);
    const result = await applyWorkspaceNodeWrite({
      workspaceId,
      baseRev: before.rev,
      // The same node, re-sent with its existing binding — a resize, or the
      // first half of a close.
      put: [chatPane('n1', 0, conversationId)],
      drop: [],
      viewer: credentialActor(ownerIds[0], null),
    });

    expect(result.status).toBe('ok');
  });
});

describe('ending a session that a concurrent admission REOPENED', () => {
  /**
   * `endSession` is an ORDER, not a transaction: `endAgentSession` stamps
   * `endedAt` outside the workspace lock (a Sprite teardown is a network call
   * and must not sit inside it), and `destroyWorkspaceTree` takes the lock
   * afterwards. An admission landing in that window writes its node AND clears
   * `endedAt`, because new work in an ended session reopens its listing
   * (#2335) — and the destroy that follows then wipes the tree that reopen just
   * created, leaving a LIVE workspace holding zero nodes and a conversation
   * with no record of membership anywhere.
   *
   * `requireEnded` re-reads the stamp inside the destroy's own transaction, so
   * the two linearize: whichever of the end and the admission got there first,
   * the state that survives is one someone asked for.
   */
  it('REFUSES the destroy and leaves the tree standing', async () => {
    const workspaceId = await createWorkspace();
    const conversationId = await createConversation();
    await db.update(agentWorkspaces).set({ endedAt: new Date() }).where(eq(agentWorkspaces.id, workspaceId));
    await seedTree(workspaceId, [root, chatPane('n1', 0, conversationId)]);

    // The admission's half of the race: it wrote its node (seeded above) and
    // reopened the listing.
    await db.update(agentWorkspaces).set({ endedAt: null }).where(eq(agentWorkspaces.id, workspaceId));

    const result = await destroyWorkspaceTree({
      workspaceId,
      actor: credentialActor(ownerIds[0], null),
      requireEnded: true,
    });

    expect(result.status).toBe('refused');
    if (result.status !== 'refused') return;
    expect(result.code).toBe('session_reopened');

    const after = await readWorkspaceNodeSnapshot(db, workspaceId);
    expect(after.nodes.map((node) => node.id).sort()).toEqual(['n1', 'root']);
  });

  it('DESTROYS when the end is still in force', async () => {
    const workspaceId = await createWorkspace();
    const conversationId = await createConversation();
    await db.update(agentWorkspaces).set({ endedAt: new Date() }).where(eq(agentWorkspaces.id, workspaceId));
    await seedTree(workspaceId, [root, chatPane('n1', 0, conversationId)]);

    const result = await destroyWorkspaceTree({
      workspaceId,
      actor: credentialActor(ownerIds[0], null),
      requireEnded: true,
    });

    expect(result.status).toBe('ok');
    const after = await readWorkspaceNodeSnapshot(db, workspaceId);
    expect(after.nodes).toEqual([]);
  });

  it('still destroys a LIVE workspace when the caller does not require the end — the flag is the guard, not the funnel', async () => {
    const workspaceId = await createWorkspace();
    const conversationId = await createConversation();
    await seedTree(workspaceId, [root, chatPane('n1', 0, conversationId)]);

    const result = await destroyWorkspaceTree({ workspaceId, actor: credentialActor(ownerIds[0], null) });

    expect(result.status).toBe('ok');
  });
});

// -----------------------------------------------------------------------------
// A ports pane's target resolves to a CONSTANT entry — it has no row to join.
// Without this `snapshot.targets` omitted it, and `list_panes` reported the
// pane as unresolved (`name: ''`) while the grid labelled it "Ports".
// -----------------------------------------------------------------------------
describe('ports pane targets', () => {
  it('a bound ports pane appears in snapshot.targets as a constant "Ports" entry addressed to this workspace', async () => {
    const workspaceId = await createWorkspace();
    await seedTree(workspaceId, [root]);
    const before = await readWorkspaceNodeSnapshot(db, workspaceId);
    const result = await applyWorkspaceNodeWrite({
      workspaceId,
      baseRev: before.rev,
      put: [{ nodeType: 'pane', id: 'pane-ports', parentId: 'root', position: 0, target: { kind: 'ports', id: workspaceId } }],
      drop: [],
      viewer: credentialActor(ownerIds[0], null),
    });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.snapshot.targets).toContainEqual({ id: workspaceId, kind: 'ports', title: 'Ports', lastMessageAt: null, agentPageId: null });
  });

  it('a ports pane pointing at ANOTHER workspace is refused — the target must be this one', async () => {
    const workspaceA = await createWorkspace();
    const workspaceB = await createWorkspace();
    await seedTree(workspaceA, [root]);
    const before = await readWorkspaceNodeSnapshot(db, workspaceA);
    const result = await applyWorkspaceNodeWrite({
      workspaceId: workspaceA,
      baseRev: before.rev,
      put: [{ nodeType: 'pane', id: 'pane-ports', parentId: 'root', position: 0, target: { kind: 'ports', id: workspaceB } }],
      drop: [],
      viewer: credentialActor(ownerIds[0], null),
    });
    expect(result.status).not.toBe('ok');
  });
});
