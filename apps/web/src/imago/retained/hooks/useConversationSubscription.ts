'use client';

import { useCallback, useEffect, useMemo, useRef } from 'react';
import { CONVERSATION_EVENTS } from '@pagespace/lib/realtime/conversation-event-names';
import type { UIMessage } from 'ai';
import { useSocket } from './useSocket';
import { useSocketStore } from '@/imago/retained/stores/useSocketStore';
import { useChannelStreamSocket, type UseChannelStreamSocketOptions } from './useChannelStreamSocket';
import { conversationMessagesActions } from '@/imago/retained/hooks/conversationMessagesActions';
import {
  loadAgentConversationMessages,
  loadGlobalConversationMessages,
  refreshConversationSnapshot,
} from '@/imago/retained/hooks/conversationMessagesLoaders';
import { buildConversationCacheHandlers } from '@/imago/retained/hooks/conversationCacheSocketHandlers';
import {
  decideConversationApply,
  type ConversationApplyDecision,
} from '@/lib/realtime/conversation-apply';
import {
  healConversationToRev,
  registerConversationWatch,
  syncWatchedConversationRevs,
  syncWatchedConversationRevsOnResume,
  unregisterConversationWatch,
} from '@/imago/retained/lib/realtime/conversation-rev-sync';
import {
  acquireConversationRoom,
  releaseConversationRoom,
} from '@/lib/realtime/conversation-room-membership';
import { shouldRefreshOnReconnect, type ConnectionStatus } from '@/lib/ai/streams/shouldRefreshOnReconnect';
import { canResumeRecovery } from '@/lib/ai/streams/canResumeRecovery';
import { useAppStateRecovery } from '@/hooks/useAppStateRecovery';
import { useEditingStore } from '@/stores/useEditingStore';
import { usePendingStreamsStore } from '@/stores/usePendingStreamsStore';
import type {
  ConversationMessagePayload,
  ConversationMessageDeletedPayload,
  ConversationUndoAppliedPayload,
} from '@/imago/retained-adapters/ui-contracts';

/**
 * `useConversationSubscription` — a surface's subscription to ONE conversation
 * (Agent-Session Single Source of Truth epic, Phase 2 / plan PR 3; spec
 * `docs/2.0-architecture/agent-sessions.md` §3 clause 3).
 *
 * This is the client half of "every surface is a subscriber that can prove it is
 * current", and it replaces the conversation half of `useChannelStreamSocket`'s
 * channel-wide subscription. Four things happen, in this order, and the order is
 * the whole design:
 *
 *  1. ENSURE A CACHE ENTRY. The loader is kicked before anything else when the
 *     conversation has none. `startLoad` materializes the entry synchronously, so
 *     from the very next line onward "subscribed" implies "cached". That is what
 *     lets the `hasEntry` gates in `conversationCacheSocketHandlers` be DELETED
 *     rather than merely relaxed: subscribe-on-open replaces them by construction.
 *     The old gate's hole was exactly the window this closes — an event landing
 *     between mount and the first fetch committing had no entry to write to and
 *     was dropped with nothing to re-deliver it.
 *
 *  2. JOIN `conv:<conversationId>`. Room membership IS the authorization: the
 *     realtime `join_conversation` handler runs `canAccessConversation` (owner OR
 *     shared + page access) and denies quietly. Re-emitted on every reconnect,
 *     because socket.io rejoins nothing for you.
 *
 *  3. BOOTSTRAP the conversation's in-flight streams. Same DB replay
 *     `useChannelStreamSocket` has always done, re-keyed by conversation via the
 *     new `?conversationId=` narrowing on `/api/ai/chat/active-streams`. The SSE
 *     token machinery underneath is untouched — `consumeStreamJoin`, the poll
 *     fallback, `claimBootstrapConsumer`, `shouldAttachStream`, `isOwnStream`, the
 *     `pendingStreams` mirror and `commitConfirmedReply` all keep working exactly
 *     as before. Streaming is still how tokens arrive; the events below are the
 *     DURABLE signal that also covers the case where both stream signals are lost.
 *
 *  4. APPLY `conversation:*` EVENTS THROUGH THE REV RULE. Every handler asks
 *     `decideConversationApply` (pure, exhaustively tested, no IO) and does one of
 *     three things: drop, apply, or refetch. Nothing here decides currency for
 *     itself.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *
 * - No self-echo skip. `triggeredBy.browserSessionId` is carried on every event
 *   and this hook ignores it on purpose: the epic's canonical bug is a user's own
 *   dispatch, made from another surface, being invisible to their own open pane.
 *   Every cache action it calls is idempotent (upsert-by-id), so the originating
 *   pane applying its own echo on top of its optimistic send is a no-op with a
 *   reconciliation attached — `applyConfirmedMessage` drops the matching
 *   `optimisticSends` entry as it commits.
 * - No message rendering decisions. The cache is merge-at-render
 *   (`selectRenderedMessages`), so a `message_created` for a streaming placeholder
 *   coexists with the live stream rather than fighting it, and no write here can
 *   blank a stream mid-flight.
 * - No `useChat` transport writes. Never replace a transport array from a socket
 *   handler; the surfaces re-seed it only at the actions that need it.
 */

/** How long a resume waits for a dropped connection to show itself and reconnect. */
export const RESUME_SETTLE_MS = 1000;
/** A reconnect this recent already refreshed everything a resume would. */
const RECENT_RECONNECT_MS = 5000;

const isReplyArriving = (conversationId: string): boolean =>
  [...usePendingStreamsStore.getState().streams.values()].some((stream) => stream.conversationId === conversationId);

export interface ConversationSubscriptionContext {
  /**
   * The STREAM channel this conversation's streams broadcast on: the agent page
   * id, or the user's global channel id.
   *
   * Pass `undefined`/`null` to skip mounting a channel stream socket entirely —
   * what the global-assistant panes do, since `GlobalChatProvider` already
   * subscribes the user's one global channel app-wide and a second subscriber
   * would only duplicate its bootstrap. The conversation plane (join, events, rev
   * check) still runs; only the stream-lifecycle attach is skipped.
   */
  channelId?: string | null;
  /**
   * The agent page hosting the conversation, or `null` for a global-assistant
   * conversation. Selects the load/refetch endpoint — NOT the same thing as
   * `channelId`, which for the global case is a derived channel id and for a
   * pane may be present while this is null.
   */
  agentPageId: string | null;
}

export interface ConversationSubscription {
  /** Re-runs the stream bootstrap — the recovery hook the send handoff needs. */
  rejoinActiveStreams: () => void;
}

export function useConversationSubscription(
  conversationId: string | null | undefined,
  ctx: ConversationSubscriptionContext,
): ConversationSubscription {
  const socket = useSocket();
  const { channelId, agentPageId } = ctx;

  // Refetch endpoint selector, stable per (agentPageId) so handlers registered
  // once don't need re-registering when unrelated props move.
  const agentPageIdRef = useRef(agentPageId);
  agentPageIdRef.current = agentPageId;

  const loadConversation = useCallback(
    (id: string): Promise<void> =>
      agentPageIdRef.current
        ? loadAgentConversationMessages(agentPageIdRef.current, id)
        : loadGlobalConversationMessages(id),
    [],
  );

  // ── 1. Ensure a cache entry (subscribe-on-open) ───────────────────────────
  // Runs BEFORE the join effect below by declaration order, and `startLoad`
  // materializes the entry synchronously, so no event can arrive at a
  // conversation this cache has never heard of.
  useEffect(() => {
    if (!conversationId) return;
    if (conversationMessagesActions.hasEntry(conversationId)) return;
    void loadConversation(conversationId);
  }, [conversationId, loadConversation]);

  // ── 2. Join the conversation's content room ───────────────────────────────
  // REFCOUNTED, for the same reason the rev-watch registry below is: room
  // membership is per-SOCKET and a tab has one socket, so an unconditional
  // `leave_conversation` on unmount evicted every OTHER subscription in the
  // tab watching the same conversation — which is the documented expected
  // shape, not an edge case. Joins stay unconditional (idempotent, and a
  // socket swap has to re-join); only the leave waits for the last holder.
  useEffect(() => {
    if (!socket || !conversationId) return;
    acquireConversationRoom(socket, conversationId);
    // socket.io rejoins no rooms on reconnect — the server's socket is brand
    // new. A bare re-join, NOT a second `acquire`: this mount already holds its
    // one reference, and taking another here would leak it (nothing releases
    // per reconnect) and strand the room joined after the last unmount.
    const rejoin = () => socket.emit('join_conversation', conversationId);
    socket.on('connect', rejoin);
    return () => {
      socket.off('connect', rejoin);
      releaseConversationRoom(socket, conversationId);
    };
  }, [socket, conversationId]);

  // ── 4. Rev-gated conversation events ──────────────────────────────────────
  useEffect(() => {
    if (!socket || !conversationId) return;

    /**
     * The one decision point. Reads the watermark straight off the store at event
     * time (never a ref snapshot — a burst of events must each see the previous
     * one's advance) and returns what to do.
     */
    const decide = (rev: number, truncated?: boolean): ConversationApplyDecision =>
      decideConversationApply(
        { rev, truncated },
        conversationMessagesActions.getRev(conversationId),
      );

    const heal = (rev: number) => {
      void healConversationToRev(conversationId, agentPageIdRef.current, Number.isFinite(rev) ? rev : null);
    };

    const applyMessage = (payload: ConversationMessagePayload) => {
      if (payload.conversationId !== conversationId) return;
      const truncated = 'truncated' in payload ? payload.truncated === true : false;
      const decision = decide(payload.rev, truncated);
      if (decision === 'drop') return;
      if (decision === 'refetch') {
        heal(payload.rev);
        return;
      }
      // `apply` implies a non-truncated payload (the pure rule guarantees it), so
      // the message is here. Upsert-by-id: idempotent against this pane's own
      // optimistic send, against the SSE commit that may already have written the
      // same id, and against a bootstrap load that raced this event.
      const message = (payload as { message: UIMessage }).message;
      if (!message || typeof message.id !== 'string') {
        // A payload shaped neither way (a rolling-deploy emitter we don't know) —
        // ask the server rather than guess.
        heal(payload.rev);
        return;
      }
      // The rev rides along onto the recorded pending mutation, so a snapshot
      // fetched by a concurrent gap-heal can tell whether it already contains
      // this write rather than replaying it over newer truth.
      conversationMessagesActions.applyConfirmedMessage(conversationId, message, payload.rev);
      conversationMessagesActions.advanceRev(conversationId, payload.rev);
    };

    const handleMessageDeleted = (payload: ConversationMessageDeletedPayload) => {
      if (payload.conversationId !== conversationId) return;
      const decision = decide(payload.rev);
      if (decision === 'drop') return;
      if (decision === 'refetch') {
        heal(payload.rev);
        return;
      }
      conversationMessagesActions.applyDelete(conversationId, payload.messageId, payload.rev);
      conversationMessagesActions.advanceRev(conversationId, payload.rev);
    };

    const handleUndoApplied = (payload: ConversationUndoAppliedPayload) => {
      if (payload.conversationId !== conversationId) return;
      // An undo restructures the conversation wholesale — there is no patch to
      // apply, only a truth to re-read. Rev-gated all the same so a redelivered
      // undo doesn't cost a fetch.
      if (decide(payload.rev) === 'drop') return;
      heal(payload.rev);
    };

    socket.on(CONVERSATION_EVENTS.messageCreated, applyMessage);
    socket.on(CONVERSATION_EVENTS.messageUpdated, applyMessage);
    socket.on(CONVERSATION_EVENTS.messageDeleted, handleMessageDeleted);
    socket.on(CONVERSATION_EVENTS.undoApplied, handleUndoApplied);

    return () => {
      socket.off(CONVERSATION_EVENTS.messageCreated, applyMessage);
      socket.off(CONVERSATION_EVENTS.messageUpdated, applyMessage);
      socket.off(CONVERSATION_EVENTS.messageDeleted, handleMessageDeleted);
      socket.off(CONVERSATION_EVENTS.undoApplied, handleUndoApplied);
    };
  }, [socket, conversationId]);

  // ── Reconnect: rejoin happened above; now prove currency in ONE request ───
  useEffect(() => {
    if (!conversationId) return;
    registerConversationWatch(conversationId, agentPageId);
    return () => unregisterConversationWatch(conversationId);
  }, [conversationId, agentPageId]);

  const connectionStatus = useSocketStore((s) => s.connectionStatus);
  const prevConnectionStatusRef = useRef<ConnectionStatus | null>(null);
  const hasInitialConnectRef = useRef(false);
  const reconnectedAtRef = useRef(0);
  useEffect(() => {
    if (!conversationId) return;
    const prev = prevConnectionStatusRef.current;
    prevConnectionStatusRef.current = connectionStatus;
    // One batched revs call for EVERY watched conversation, not one per hook —
    // that is why the registry is module-level. Co-mounted subscriptions all
    // observe this same transition and join the one in-flight request.
    if (shouldRefreshOnReconnect(prev, connectionStatus, hasInitialConnectRef.current)) {
      reconnectedAtRef.current = Date.now();
      void syncWatchedConversationRevs();
    }
    if (prev !== 'connected' && connectionStatus === 'connected') {
      hasInitialConnectRef.current = true;
    }
  }, [conversationId, connectionStatus]);

  // ── 3. Stream plane: the preserved SSE machinery, conversation-scoped ─────
  // The shared socket-events → cache protocol (commit / promote-own-sends /
  // snapshot heal). Its `hasEntry` gates are gone — see that module — because
  // step 1 above makes them unnecessary rather than merely optional.
  const cacheHandlers = useMemo<UseChannelStreamSocketOptions>(
    () => ({
      ...buildConversationCacheHandlers({
        reloadConversation: (id) => loadConversation(id),
        refreshSnapshot: (id) => refreshConversationSnapshot(agentPageIdRef.current, id),
      }),
    }),
    // `loadConversation` alone, and it is `useCallback`'d with no deps. This
    // memo used to spread a caller-supplied `streamOptions` that no call site
    // ever passed (review finding — all three omit it), which made an OBJECT
    // the memo's dependency: the first caller to pass an unmemoized literal
    // would have re-registered every handler on every render, the exact churn
    // `16e3d2b90` was fixing. Removed rather than documented — an extension
    // point with no extenders is a hazard with no payer.
    [loadConversation],
  );

  // A `undefined` channelId makes this a no-op by the hook's own contract (and
  // its returned rejoin a no-op with it) — the global-assistant pane case.
  const { rejoinActiveStreams } = useChannelStreamSocket(
    channelId ?? undefined,
    cacheHandlers,
    conversationId ?? null,
  );

  // ── Resume: back from the background on a connection that never dropped ────
  // A dropped one reconnects, and everything above runs again. This covers the rest: a phone can
  // sleep through events, or lose a reply's stream, while its socket still looks connected.
  const subscribedIdRef = useRef<string | null>(null);
  useEffect(() => {
    subscribedIdRef.current = conversationId ?? null;
    return () => { subscribedIdRef.current = null; };
  }, [conversationId]);
  const mayResume = () =>
    canResumeRecovery(subscribedIdRef.current, useEditingStore.getState().isAnyEditing());
  useAppStateRecovery({
    enabled: mayResume,
    onResume: async () => {
      const resumedAt = Date.now();
      await new Promise((resolve) => setTimeout(resolve, RESUME_SETTLE_MS));
      if (!mayResume()) return;
      if (useSocketStore.getState().connectionStatus !== 'connected') return;
      if (reconnectedAtRef.current > resumedAt - RECENT_RECONNECT_MS) return;
      // Finds replies started or ended while away. It loads no messages and leaves a live reply
      // alone; one that ended unseen is reported as ended, which refreshes its chat.
      rejoinActiveStreams();
      await syncWatchedConversationRevsOnResume(isReplyArriving);
    },
  });

  return { rejoinActiveStreams };
}
