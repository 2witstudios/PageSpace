/**
 * Production facts for the account relay's admission (ADR 0012). Wiring only:
 * the decision is `decideRelayAdmission`, the resolver is `account-relay.ts`.
 */
import { getDriveMemberUserIds } from '@pagespace/lib/services/drive-member-service';
import { getAccountAuthority } from './account-authority-client';
import { createAccountRelayResolver, type ResolveAccountRelay } from './account-relay';
import { findSessionForConversation } from '@/lib/agent-workspaces/agent-workspaces-runtime';
import { sendAccountRequest } from '@/lib/ai/tools/http-request-tools';

/**
 * Everyone who can run code in a drive's sandboxes: the drive's audience as the
 * permissions layer defines it (owner, accepted members, org-role members). That is
 * exactly who `decideAgentSessionAccess` admits to a drive session. A missing drive
 * has no audience and is never treated as solo (null).
 */
export async function readDrivePrincipals(driveId: string): Promise<readonly string[] | null> {
  const members = await getDriveMemberUserIds(driveId);
  return members.length === 0 ? null : [...new Set(members)];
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
