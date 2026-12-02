import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { conversationRepository } from '@/lib/repositories/conversation-repository';
import { findOwnImagoHomeDriveId } from './imago-agent-context';

export async function resolveUserAssistantIdentity(actor: AccessActor, conversationId: string | undefined) {
  if (!conversationId) return null;
  const conversation = await conversationRepository.getConversation(conversationId);
  if (!conversation || conversation.userId !== actor.userId || !conversation.isActive) return null;
  if (conversation.type === 'global') return { kind: 'classic' as const };
  if (conversation.type !== 'page' || !conversation.contextId) return null;
  const homeDriveId = await findOwnImagoHomeDriveId(actor.userId, conversation.contextId);
  return homeDriveId ? { kind: 'imago' as const, homeDriveId, agentPageId: conversation.contextId } : null;
}
