/**
 * Repository for connection-by-email invitation database operations.
 * Mirrors the shape of `drive-invite-repository.ts`.
 *
 * Connection acceptance creates a `connections` row in PENDING state — not
 * ACCEPTED. The design (see every-invite-flow plan) treats connect-as-collab
 * as a personal user-to-user choice that should not be auto-granted by an
 * email-control proof alone. The invited user still confirms from the
 * connections UI.
 */

import { db } from '@pagespace/db/db'
import { eq, and, gt, lte, isNull } from '@pagespace/db/operators'
import { userEmailMatch, decryptUserRow } from '@pagespace/lib/auth/user-repository'
import { decryptField } from '@pagespace/lib/encryption/field-crypto'
import { users } from '@pagespace/db/schema/auth'
import { pendingConnectionInvites } from '@pagespace/db/schema/pending-connection-invites';
import { withAgentMarker } from '@pagespace/lib/auth/agent/display-name';
import { findPairConnection, requestConnection, type RequestConnectionResult } from './connection-request-repository';

/** Thrown inside the consume transaction so the invite is left unconsumed. */
class ConnectionExists extends Error {
  constructor(readonly status: 'PENDING' | 'ACCEPTED' | 'BLOCKED') {
    super('A connection already exists for this pair');
  }
}

export const connectionInviteRepository = {
  async findPendingInviteByTokenHash(tokenHash: string): Promise<{
    id: string;
    email: string;
    invitedBy: string;
    inviterName: string;
    /** `agent` = the inviter is a self-named AI agent account (Phase 2b). */
    inviterAccountType: 'human' | 'agent';
    requestMessage: string | null;
    expiresAt: Date;
    consumedAt: Date | null;
  } | null> {
    const results = await db
      .select({
        id: pendingConnectionInvites.id,
        email: pendingConnectionInvites.email,
        invitedBy: pendingConnectionInvites.invitedBy,
        inviterName: users.name,
        inviterAccountType: users.accountType,
        requestMessage: pendingConnectionInvites.requestMessage,
        expiresAt: pendingConnectionInvites.expiresAt,
        consumedAt: pendingConnectionInvites.consumedAt,
      })
      .from(pendingConnectionInvites)
      .innerJoin(users, eq(users.id, pendingConnectionInvites.invitedBy))
      .where(eq(pendingConnectionInvites.tokenHash, tokenHash))
      .limit(1);
    const row = results.at(0);
    if (!row) return null;
    // Decrypt the inviter's joined name PII at the edge (GDPR #965) — this flows
    // to the invite/signup screens (legacy plaintext passes through unchanged).
    row.inviterName = await decryptField(row.inviterName);
    return row;
  },

  async createPendingInvite(input: {
    tokenHash: string;
    email: string;
    invitedBy: string;
    requestMessage: string | null;
    expiresAt: Date;
    now: Date;
  }) {
    const { tokenHash, email, invitedBy, requestMessage, expiresAt, now } = input;
    return db.transaction(async (tx) => {
      // Sweep already-expired unconsumed rows for the same (invitedBy, email)
      // pair so the partial unique index doesn't block a legitimate re-invite.
      await tx.delete(pendingConnectionInvites).where(
        and(
          eq(pendingConnectionInvites.invitedBy, invitedBy),
          eq(pendingConnectionInvites.email, email),
          isNull(pendingConnectionInvites.consumedAt),
          lte(pendingConnectionInvites.expiresAt, now),
        )
      );
      const [row] = await tx
        .insert(pendingConnectionInvites)
        .values({ tokenHash, email, invitedBy, requestMessage, expiresAt })
        .returning();
      return row;
    });
  },

  async deletePendingInvite(inviteId: string): Promise<void> {
    await db.delete(pendingConnectionInvites).where(
      eq(pendingConnectionInvites.id, inviteId),
    );
  },

  async findActivePendingInviteByOwnerAndEmail(
    invitedBy: string,
    email: string,
    now: Date,
  ): Promise<{ id: string } | null> {
    const results = await db
      .select({ id: pendingConnectionInvites.id })
      .from(pendingConnectionInvites)
      .where(
        and(
          eq(pendingConnectionInvites.invitedBy, invitedBy),
          eq(pendingConnectionInvites.email, email),
          isNull(pendingConnectionInvites.consumedAt),
          gt(pendingConnectionInvites.expiresAt, now),
        )
      )
      .limit(1);
    return results.at(0) ?? null;
  },

  async findExistingConnection(
    userId: string,
    inviterId: string,
  ): Promise<{ id: string; status: 'PENDING' | 'ACCEPTED' | 'BLOCKED' } | null> {
    return findPairConnection(userId, inviterId);
  },

  async findUnconsumedActiveInvitesByEmail(
    email: string,
    now: Date,
  ): Promise<Array<{ id: string; invitedBy: string; requestMessage: string | null }>> {
    return db
      .select({
        id: pendingConnectionInvites.id,
        invitedBy: pendingConnectionInvites.invitedBy,
        requestMessage: pendingConnectionInvites.requestMessage,
      })
      .from(pendingConnectionInvites)
      .where(
        and(
          eq(pendingConnectionInvites.email, email),
          isNull(pendingConnectionInvites.consumedAt),
          gt(pendingConnectionInvites.expiresAt, now),
        ),
      );
  },

  async consumeInviteAndCreateConnection(input: {
    inviteId: string;
    invitedBy: string;
    userId: string;
    requestMessage: string | null;
    now: Date;
  }): Promise<
    | { ok: true; connectionId: string; status: 'PENDING' | 'ACCEPTED' }
    | { ok: false; reason: 'TOKEN_CONSUMED' | 'ALREADY_CONNECTED' | 'TOKEN_NOT_FOUND' }
  > {
    try {
      return await db.transaction(async (tx) => {
        const consumed = await tx
          .update(pendingConnectionInvites)
          .set({ consumedAt: input.now })
          .where(
            and(
              eq(pendingConnectionInvites.id, input.inviteId),
              isNull(pendingConnectionInvites.consumedAt),
            ),
          )
          .returning({ id: pendingConnectionInvites.id });
        if (consumed.length === 0) return { ok: false as const, reason: 'TOKEN_CONSUMED' as const };

        const result = await requestConnection(
          { requesterId: input.invitedBy, targetId: input.userId, requestMessage: input.requestMessage },
          tx,
        );
        if (!result.ok) throw new ConnectionExists(result.status);
        return { ok: true as const, connectionId: result.connection.id, status: 'PENDING' as const };
      });
    } catch (error) {
      if (!(error instanceof ConnectionExists)) throw error;
      // A block reads as an invite that is gone: "already connected" would be untrue, and a hint.
      return { ok: false, reason: error.status === 'BLOCKED' ? 'TOKEN_NOT_FOUND' : 'ALREADY_CONNECTED' };
    }
  },

  async findUserIdByEmail(
    email: string,
  ): Promise<{ id: string; emailVerified: Date | null; suspendedAt: Date | null } | null> {
    const user = await db.query.users.findFirst({
      where: userEmailMatch(email),
      columns: { id: true, emailVerified: true, suspendedAt: true },
    });
    return user
      ? { id: user.id, emailVerified: user.emailVerified ?? null, suspendedAt: user.suspendedAt ?? null }
      : null;
  },

  async createDirectConnection(input: {
    inviterUserId: string;
    targetUserId: string;
    requestMessage?: string;
  }): Promise<RequestConnectionResult> {
    return requestConnection({
      requesterId: input.inviterUserId,
      targetId: input.targetUserId,
      requestMessage: input.requestMessage ?? null,
    });
  },

  /**
   * The inviter as named in invite emails and notifications. Plain text cannot
   * carry a badge, so an AI agent account's self-chosen name carries the
   * marker in the text itself (Agent Signup Phase 2b).
   */
  async findInviterDisplay(userId: string): Promise<{ name: string; email: string } | null> {
    const user = await db.query.users.findFirst({
      where: eq(users.id, userId),
      columns: { name: true, email: true, accountType: true },
    });
    if (!user) return null;
    const decrypted = await decryptUserRow({ name: user.name, email: user.email });
    return { name: withAgentMarker(decrypted.name, user.accountType), email: decrypted.email };
  },
};
