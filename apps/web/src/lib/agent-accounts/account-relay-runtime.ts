/**
 * Production facts for the account relay's admission (ADR 0012). Wiring only:
 * the decision is `decideRelayAdmission`, the resolver is `account-relay.ts`.
 */
import { eq } from '@pagespace/db/operators';
import { db } from '@pagespace/db/db';
import { drives } from '@pagespace/db/schema/core';
import { driveMembers } from '@pagespace/db/schema/members';
import { getAccountAuthority } from './account-authority-client';
import { createAccountRelayResolver, type ResolveAccountRelay } from './account-relay';
import { findSessionForConversation } from '@/lib/agent-workspaces/agent-workspaces-runtime';
import { sendAccountRequest } from '@/lib/ai/tools/http-request-tools';

/**
 * Everyone who can run code in a drive's sandboxes: its owner and every
 * member row, pending invites included. An organization's drive is reachable
 * through org roles too, so it is never treated as solo (null).
 */
export async function readDrivePrincipals(driveId: string): Promise<readonly string[] | null> {
  const drive = await db.query.drives.findFirst({ where: eq(drives.id, driveId), columns: { ownerId: true, orgId: true } });
  if (drive === undefined || drive.orgId !== null) return null;
  const members = await db.select({ userId: driveMembers.userId }).from(driveMembers).where(eq(driveMembers.driveId, driveId));
  return [...new Set([drive.ownerId, ...members.map((member) => member.userId)])];
}

export const productionAccountRelayResolver: ResolveAccountRelay = createAccountRelayResolver({
  accountsConfigured: () => getAccountAuthority() !== null,
  findSession: async (conversationId) => {
    const session = await findSessionForConversation(conversationId);
    return session === null ? null : { ownerId: session.ownerId, driveId: session.driveId };
  },
  drivePrincipals: readDrivePrincipals,
  send: sendAccountRequest,
});
