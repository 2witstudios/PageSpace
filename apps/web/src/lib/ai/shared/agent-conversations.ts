import type { UIMessage } from 'ai';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { getBrowserSessionId } from '@/lib/ai/core/browser-session-id';

export interface AgentConversationSummary {
  id: string;
  title?: string | null;
  lastMessageAt?: string;
  createdAt?: string;
  /** The session (workspace) the thread was born into — null/absent for a plain page chat. */
  sessionId?: string | null;
}

interface AgentConversationsResponse {
  conversations?: AgentConversationSummary[];
}

export interface PaginationInfo {
  hasMore: boolean;
  nextCursor: string | null;
  prevCursor: string | null;
  limit: number;
  direction: string;
}

interface AgentMessagesResponse {
  messages?: UIMessage[];
  pagination?: PaginationInfo;
  /** `conversations.rev` at read time; absent on a pre-cutover build mid-rollout. */
  rev?: number | null;
}

interface AgentConversationCreateResponse {
  conversationId?: string;
  id?: string;
}

export interface FetchAgentMessagesOptions {
  limit?: number;
  cursor?: string;
  direction?: 'before' | 'after';
  /**
   * Include the in-flight streaming placeholder row (the route excludes it by
   * default). Cache loads pass this so a history rejoin can see a conversation
   * that is still generating — `selectRenderedMessages` renders the live
   * pending-stream entry in place of the placeholder row (E2 D task
   * co2as25wcpme4m4gxqu4zgcj: the badge lit but agent click-through showed a
   * stale placeholder because these loads never asked for it).
   */
  includeStreaming?: boolean;
}

export interface FetchAgentMessagesResult {
  messages: UIMessage[];
  pagination: PaginationInfo | null;
  /**
   * The `conversations.rev` this snapshot was read at (Agent-Session SSoT epic,
   * Phase 2) — the cache entry's watermark. `null` when the route answered a
   * legacy shape (bare array) or the conversation has no row: no baseline, so
   * the subscriber refetches on any versioned event rather than guessing.
   */
  rev: number | null;
}

/**
 * Fetch agent conversation messages with optional pagination.
 * Default behavior (no options): fetches the most recent 50 messages.
 */
export async function fetchAgentConversationMessages(
  agentId: string,
  conversationId: string,
  options?: FetchAgentMessagesOptions
): Promise<FetchAgentMessagesResult> {
  const params = new URLSearchParams();
  if (options?.limit) params.set('limit', String(options.limit));
  if (options?.cursor) params.set('cursor', options.cursor);
  if (options?.direction) params.set('direction', options.direction);
  if (options?.includeStreaming) params.set('includeStreaming', '1');

  const queryString = params.toString();
  const url = `/api/ai/page-agents/${agentId}/conversations/${conversationId}/messages${queryString ? `?${queryString}` : ''}`;

  const response = await fetchWithAuth(url);
  if (!response.ok) {
    throw Object.assign(
      new Error(`Failed to load messages for agent ${agentId}, conversation ${conversationId}`),
      { status: response.status },
    );
  }
  const data = (await response.json()) as AgentMessagesResponse | UIMessage[];

  // Handle legacy response format (array of messages)
  if (Array.isArray(data)) {
    return {
      messages: data,
      pagination: null,
      rev: null,
    };
  }

  return {
    messages: data.messages || [],
    pagination: data.pagination || null,
    rev: typeof data.rev === 'number' ? data.rev : null,
  };
}

export async function fetchMostRecentAgentConversation(
  agentId: string
): Promise<AgentConversationSummary | null> {
  const response = await fetchWithAuth(
    `/api/ai/page-agents/${agentId}/conversations?limit=1`
  );
  if (!response.ok) {
    throw new Error(`Failed to load conversations for agent ${agentId}`);
  }
  const data = (await response.json()) as AgentConversationsResponse;
  return data.conversations?.[0] ?? null;
}

/** Conversations per page when looking up a deep link (the route allows up to 200). */
const LOOKUP_PAGE_SIZE = 200;
/** Pages to walk before giving up (10 × 200 = the 2,000 most recent conversations). */
const LOOKUP_MAX_PAGES = 10;

interface AgentConversationsPage extends AgentConversationsResponse {
  pagination?: { hasMore?: boolean };
}

/**
 * The session a deep-linked conversation was born into (SLP-2.1: a notification names only the
 * conversation and the message). Walks the agent's conversations newest first, page by page:
 * `null` = a plain page chat, `undefined` = not found (the caller opens it as plain chat).
 */
export async function fetchAgentConversationSession(
  agentId: string,
  conversationId: string,
): Promise<string | null | undefined> {
  for (let page = 0; page < LOOKUP_MAX_PAGES; page += 1) {
    const response = await fetchWithAuth(
      `/api/ai/page-agents/${agentId}/conversations?page=${page}&pageSize=${LOOKUP_PAGE_SIZE}`,
    );
    if (!response.ok) {
      throw new Error(`Failed to load conversations for agent ${agentId}`);
    }
    const data = (await response.json()) as AgentConversationsPage;
    const match = data.conversations?.find((conversation) => conversation.id === conversationId);
    if (match) return match.sessionId ?? null;
    if (!data.pagination?.hasMore) return undefined;
  }
  return undefined;
}

/**
 * Persist a new agent conversation. Pass `conversationId` (client-generated
 * cuid2) so the caller's identity is known synchronously — this call becomes
 * a fire-and-forget, idempotent persist rather than the source of the id.
 */
export async function createAgentConversation(
  agentId: string,
  conversationId?: string
): Promise<string> {
  const response = await fetchWithAuth(`/api/ai/page-agents/${agentId}/conversations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Browser-Session-Id': getBrowserSessionId(),
    },
    body: JSON.stringify(conversationId ? { conversationId } : {}),
  });
  if (!response.ok) {
    throw new Error(`Failed to create conversation for agent ${agentId}`);
  }
  // Caller already knows the id it asked the server to persist — no need to
  // parse the body to learn it.
  if (conversationId) return conversationId;

  const data = (await response.json()) as AgentConversationCreateResponse;
  const resolvedId = data.conversationId || data.id;
  if (!resolvedId) {
    throw new Error('Conversation id missing in response');
  }
  return resolvedId;
}
