/**
 * Shared AI hooks - used by both Agent engine and Global Assistant engine
 */

export { useMCPTools } from '@/lib/ai/shared/hooks/useMCPTools';
export { useConversations } from './useConversations';
export { useConversationIdentity } from '@/lib/ai/shared/hooks/useConversationIdentity';
export type { ConversationIdentityResolveResult } from '@/lib/ai/shared/hooks/useConversationIdentity';
export { useMessageActions } from '@/lib/ai/shared/hooks/useMessageActions';
export { useCacheMessageActions } from './useCacheMessageActions';
export { useProviderSettings } from './useProviderSettings';
export { useStreamingRegistration } from '@/lib/ai/shared/hooks/useStreamingRegistration';
export { useSendHandoff } from '@/lib/ai/shared/hooks/useSendHandoff';
export { useQueuedSends } from './useQueuedSends';
export { useResumeBootstrap } from '@/lib/ai/shared/hooks/useResumeBootstrap';
export { useAnswerAskUser } from './useAnswerAskUser';
export { useChatErrorCause } from '@/lib/ai/shared/hooks/useChatErrorCause';

export { useChatSession } from './useChatSession';
export type { ChatSessionStatus, UseChatSessionResult } from './useChatSession';

// Pure functions (no hooks, no side effects)
export { buildGlobalChatRequestBody } from '../global-chat-request-body';
