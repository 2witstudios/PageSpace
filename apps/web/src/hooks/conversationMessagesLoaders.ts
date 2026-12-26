import type { UIMessage } from 'ai';
import type { ChatTurn } from '@/imago/ui/chat/chat-after-page';
import { fetchAgentConversationMessages } from '@/lib/ai/shared/agent-conversations';
import { conversationMessagesActions } from '@/hooks/conversationMessagesActions';

/**
 * Background snapshot heal (F6, PR #2098 review): re-fetch the conversation and
 * commit via `applyServerSnapshot` — no `startLoad`, so `loadStatus` never flips
 * to 'loading' (no input-disable flicker, no skeleton) and mutations recorded
 * while the fetch was in flight are replayed onto the snapshot.
 *
 * Used after a stream-complete commit: the committed pending-stream parts give
 * instant render continuity, but the socket broadcast can outrace the SSE
 * multicast's final frames, so the parts may be a truncated snapshot — this
 * reconciles the authoritative DB row shortly after. Best-effort: a failure
 * leaves the committed parts standing (warn, never a UI error).
 */
// In-flight dedup: with event-conversation dispatch, co-mounted subscribers on the
// same channel each fire the heal for one completion — identical fetches whose
// second commit the CR4 token guard would drop anyway. Coalesce them instead of
// paying the duplicate network round-trip. Keyed per (endpoint, conversation);
// cleared on settle, so a heal AFTER this one still fetches fresh.
type ConversationSnapshot = UIMessage[] | 'inaccessible' | undefined;
const inFlightSnapshotRefreshes = new Map<string, Promise<ConversationSnapshot>>();
const snapshotKey = (agentId: string, conversationId: string) => `${agentId}:${conversationId}`;

const isInaccessible = (status: unknown): boolean =>
  status === 401 || status === 403 || status === 404 || status === 410;

const refreshSnapshot = (agentId: string, conversationId: string): Promise<ConversationSnapshot> => {
  const key = snapshotKey(agentId, conversationId);
  const inFlight = inFlightSnapshotRefreshes.get(key);
  if (inFlight) return inFlight;
  const refresh = doRefreshConversationSnapshot(agentId, conversationId).finally(() => {
    inFlightSnapshotRefreshes.delete(key);
  });
  inFlightSnapshotRefreshes.set(key, refresh);
  return refresh;
};

export async function refreshConversationSnapshot(agentId: string, conversationId: string): Promise<void> {
  await refreshSnapshot(agentId, conversationId);
}

/** A completed send must not use a read that was already in flight before completion. */
export async function recoverCompletedReplyParts(
  agentId: string,
  conversationId: string,
  messageId: string,
): Promise<UIMessage['parts'] | 'inaccessible' | null> {
  const earlierRead = inFlightSnapshotRefreshes.get(snapshotKey(agentId, conversationId));
  if (earlierRead) await earlierRead;
  const messages = await refreshSnapshot(agentId, conversationId);
  if (messages === 'inaccessible') return messages;
  const reply = messages?.find((message) =>
    message.id === messageId && message.role === 'assistant' &&
    (message as UIMessage & { status?: string }).status !== 'streaming',
  );
  return reply?.parts ?? null;
}

const doRefreshConversationSnapshot = async (
  agentId: string,
  conversationId: string,
): Promise<ConversationSnapshot> => {
  // Token BEFORE the fetch: any generation movement while the fetch is in flight
  // (a loud load, a fresher snapshot committing) invalidates this commit (CR4).
  const token = conversationMessagesActions.beginServerSnapshot(conversationId);
  try {
    const result = await fetchAgentConversationMessages(agentId, conversationId, {
      limit: 50,
      includeStreaming: true,
    });
    conversationMessagesActions.applyServerSnapshot(
      conversationId,
      token,
      result.messages,
      result.pagination ?? undefined,
      result.rev,
    );
    return result.messages;
  } catch (error) {
    console.warn('[conversationMessagesLoaders] snapshot refresh failed', conversationId, error);
    if (error instanceof Error && 'status' in error && isInaccessible(error.status)) return 'inaccessible';
  }
};

/**
 * The shared cache load path (PR 5B) — the ONE way a conversation's DB
 * messages reach `useConversationMessagesStore`. Every load/refresh trigger
 * (conversation select, socket reconnect, undo, pull-up refresh, app resume)
 * funnels through these two functions, so staleness is decided once, by the
 * store's `loadGeneration` gate, instead of per-surface requested-id refs.
 *
 * Both loaders carry `includeStreaming=1` UNIFORMLY (absorbed E2 D task): a
 * conversation opened from a streaming-badged history entry has an in-flight
 * 'streaming' placeholder row that a default fetch excludes. Including it is
 * what lets `selectRenderedMessages` recognize the collision with the live
 * pending-stream entry and render the live stream in place of the stale
 * placeholder. Harmless for the common non-streaming case: no such row exists.
 *
 * Failure marks the entry's `loadStatus` 'error' (surfaces render a retry
 * affordance from the cache) and never clears cached messages — plus a
 * console.warn, since a swallowed load failure is a silent degradation.
 *
 * `turn` holds the request back, not the entry: the chat is 'loading' from the call, so live
 * events and replies reach it meanwhile, and a newer load takes over from a waiting one.
 */
export const loadAgentConversationMessages = async (
  agentId: string,
  conversationId: string,
  turn: ChatTurn | null = null,
): Promise<void> => {
  const generation = conversationMessagesActions.startLoad(conversationId);
  if (turn !== null) {
    await turn.wait();
    if (!conversationMessagesActions.isLoadCurrent(conversationId, generation)) return;
  }
  try {
    const result = await fetchAgentConversationMessages(agentId, conversationId, {
      limit: 50,
      includeStreaming: true,
    });
    if (!conversationMessagesActions.isLoadCurrent(conversationId, generation)) return;
    conversationMessagesActions.applyLoad(
      conversationId,
      generation,
      result.messages,
      result.pagination ?? undefined,
      result.rev,
    );
  } catch (error) {
    console.warn('[conversationMessagesLoaders] agent load failed', agentId, conversationId, error);
    conversationMessagesActions.failLoad(conversationId, generation);
  }
};

/**
 * Loads the next OLDER page for a conversation (epic leaf 6.6, scroll-to-top) and
 * prepends it. Guarded by hasMoreOlder/isLoadingOlder so a rapid double-trigger (fast
 * scroll) fetches once, and generation-gated the same way as the initial load — a
 * conversation switch mid-fetch (which calls startLoad, bumping the generation) makes
 * this page a safe no-op on arrival.
 */
export const loadOlderAgentConversationMessages = async (
  agentId: string,
  conversationId: string,
): Promise<void> => {
  const entry = conversationMessagesActions.getEntry(conversationId);
  if (!entry.hasMoreOlder || entry.isLoadingOlder) return;

  const generation = conversationMessagesActions.beginServerSnapshot(conversationId);
  conversationMessagesActions.startLoadingOlder(conversationId);
  try {
    const result = await fetchAgentConversationMessages(agentId, conversationId, {
      limit: 50,
      direction: 'before',
      cursor: entry.olderCursor ?? undefined,
    });
    conversationMessagesActions.applyOlderPage(
      conversationId,
      generation,
      result.messages,
      result.pagination?.hasMore ?? false,
      result.pagination?.nextCursor ?? null,
    );
  } catch (error) {
    console.warn('[conversationMessagesLoaders] loadOlder agent failed', agentId, conversationId, error);
    conversationMessagesActions.failLoadingOlder(conversationId, generation);
  }
};
