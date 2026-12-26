import { createId } from '@paralleldrive/cuid2';
import { db } from '@pagespace/db/db';
import { conversations } from '@pagespace/db/schema/conversations';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { ensureDriveSessionForConversation, findOrProvisionHomeDriveId } from '@/lib/agent-workspaces/agent-workspaces-runtime';

/** The person's own Imago page, made with their Home drive when they have none. */
export async function imagoPageOf(userId: string): Promise<string> {
  await provisionHomeDriveIfNeeded(userId);
  return (await provisionImagoAgents(userId)).agents.imago;
}

/** A chat of theirs on it, in no workspace yet. */
export async function imagoChat(userId: string, id = createId()): Promise<string> {
  await db.insert(conversations).values({ id, userId, type: 'page', contextId: await imagoPageOf(userId), isActive: true });
  return id;
}

/** The workspace the first tool call of that chat would open. */
export async function openImagoSession(conversationId: string, actor: AccessActor, label = 'Imago') {
  return ensureDriveSessionForConversation(
    conversationId, actor, await findOrProvisionHomeDriveId(actor.userId), label, 'home', { requireHome: true },
  );
}
