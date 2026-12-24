'use client';

import { isAssistantDefaultUnavailable } from '@pagespace/lib/drive-envs/env-contract';

import { useMemo, useState } from 'react';
import { useRouter } from '@/retained-adapters/navigation';
import { formatDistanceToNow } from 'date-fns';
import { ChevronLeft, ChevronRight, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import useSWR, { useSWRConfig } from 'swr';

import { AgentOrb } from '@/ui/metal/agent-orb/agent-orb';
import { ImagoOrb } from '@/ui/metal/imago-orb/imago-orb';
import { fetchWithAuth, post, ApiRequestError } from '@/retained/lib/auth/auth-fetch';
import { useAgentSurfaceStore } from '@/retained/stores/agents/useAgentSurfaceStore';
import { useRetainedChatSelection } from '@/retained-adapters/session-selection';
import { useDriveStore } from '@/retained/hooks/useDrive';
import { cn } from '@/retained/lib/utils';
import EmptyState from './EmptyState';
import { resolveNavigationTarget, type ClaimableFallback } from './resolveNavigationTarget';
import { classifySpawnRefusal, claimConflictWorkspaceId } from './spawn-refusal';
import { isAgentWorkspacesKey } from './panes/workspace-conversations';
// The row/response shapes come from the ONE shared declaration of this
// endpoint's wire contract. This file used to keep its own `PastConversationDTO`
// copy, which said `sessionId` where the server says `workspaceId` — see
// `past-conversation-dto.ts` for why that compiled and what it broke.
import type {
  PastConversationDTO,
  PastConversationsResponseDTO,
} from '@/retained/lib/agent-workspaces/past-conversation-dto';

const PAGE_SIZE = 20;

async function conversationsFetcher(url: string): Promise<PastConversationsResponseDTO> {
  const response = await fetchWithAuth(url);
  if (!response.ok) throw new Error(`Failed to list conversations (${response.status})`);
  return response.json();
}

function buildKey(driveId: string | undefined, cursor: string | null): string {
  const params = new URLSearchParams();
  if (driveId) params.set('driveId', driveId);
  params.set('limit', String(PAGE_SIZE));
  if (cursor) params.set('cursor', cursor);
  return `/api/agent-workspaces/conversations?${params.toString()}`;
}

function rowLabel(row: PastConversationDTO): string {
  if (row.title) return row.title;
  if (row.type === 'page') return row.pageTitle ?? 'Untitled conversation';
  if (row.type === 'global') return 'Global assistant chat';
  if (row.type === 'client') return 'API conversation';
  return 'Untitled conversation';
}

function rowSubtitle(row: PastConversationDTO, showDrive: boolean, driveName: string | undefined): string {
  const parts: string[] = [];
  if (row.workspaceId) {
    parts.push(row.sessionName ? row.sessionName : 'Session');
  } else if (row.type === 'page' && row.pageTitle) {
    parts.push(row.pageTitle);
  } else if (row.type === 'global') {
    parts.push('Global assistant');
  } else if (row.type === 'client') {
    parts.push('Created via API');
  }
  if (showDrive && driveName) parts.push(driveName);
  return parts.join(' · ');
}

/**
 * Default middle-panel view for the Agents surface: every past conversation
 * the requester owns, newest first, cursor-paginated. Each page is its own
 * SWR key (`cursor` is part of the key) — already-visited pages replay from
 * cache instead of refetching, and a new cursor's fetch can never race or
 * clobber a different cursor's cached state.
 */
export default function AgentsPastConversationsList({ driveId }: { driveId?: string }) {
  const { mutate: mutate } = useSWRConfig();
  const router = useRouter();
  const selectConversation = useAgentSurfaceStore((state) => state.selectConversation);
  const selectChat = useRetainedChatSelection(state => state.select);
  const drives = useDriveStore((state) => state.drives);

  const [cursorStack, setCursorStack] = useState<Array<string | null>>([null]);
  const [pageIndex, setPageIndex] = useState(0);
  const cursor = cursorStack[pageIndex];
  // Guards against a double-click spawning two sessions for the same row —
  // the second claim would lose the race, 409, and have its session rolled
  // back server-side. Also drives the row's disabled/spinner state.
  const [claimingId, setClaimingId] = useState<string | null>(null);

  const { data, error, isLoading, isValidating } = useSWR<PastConversationsResponseDTO>(
    buildKey(driveId, cursor),
    conversationsFetcher,
    {
      revalidateOnFocus: false,
      // A failed Next/Prev fetch must not strand the user on a dead-end
      // error screen with no way back: keeping the last successful page's
      // data visible means the list and Prev/Next stay usable (Prev — the
      // one real escape hatch, since it replays an already-cached page)
      // while an inline notice covers the failed request, instead of the
      // whole view flipping to a full-screen error with no controls at all.
      keepPreviousData: true,
    },
  );

  const driveNameById = useMemo(() => new Map(drives.map((d) => [d.id, d.name])), [drives]);

  const navigateFallback = (fallback: ClaimableFallback) => {
    switch (fallback.kind) {
      case 'page':
        router.push(
          `/dashboard/${fallback.driveId}/${fallback.pageId}?conversationId=${encodeURIComponent(fallback.conversationId)}`,
        );
        return;
      case 'global':
        selectChat({ sessionId: null, conversationId: fallback.conversationId, agentId: null, driveId: fallback.driveId ?? null, isReadOnly: false });
        router.push(
          fallback.driveId
            ? `/dashboard/${fallback.driveId}?c=${encodeURIComponent(fallback.conversationId)}`
            : `/dashboard?c=${encodeURIComponent(fallback.conversationId)}`,
        );
        return;
      case 'unavailable':
        toast.info("This conversation can't be opened here yet.");
        return;
    }
  };

  const handleRowClick = async (row: PastConversationDTO, useHomeForSession = false) => {
    const target = resolveNavigationTarget(row, driveId);
    switch (target.kind) {
      case 'pane':
        selectConversation({ sessionId: target.sessionId, conversationId: target.conversationId, agentId: target.agentId });
        return;
      case 'claimable': {
        if (claimingId) return;
        setClaimingId(target.conversationId);
        try {
          const created = await post<{ session: { workspaceId: string }; conversationId: string }>(
            '/api/agent-workspaces',
            { firstThing: 'claim', conversationId: target.conversationId, driveId: target.driveId ?? undefined, ...(useHomeForSession && { useHomeForSession: true }) },
          );
          // The sidebar (and any other pane) reads this same shared listing —
          // without this, the freshly claimed session is invisible there until
          // its own 20s poll happens to fire.
          void mutate(isAgentWorkspacesKey);
          selectConversation({
            sessionId: created.session.workspaceId,
            conversationId: created.conversationId,
            agentId: target.agentPageId,
          });
        } catch (error) {
          if (error instanceof ApiRequestError && isAssistantDefaultUnavailable(error.body)) {
            toast.error('Your default environment is unavailable', {
              description: 'Open the conversation again to retry.',
              action: { label: 'Use Home for this session', onClick: () => void handleRowClick(row, true) },
            });
            return;
          }
          const status = error instanceof ApiRequestError ? error.status : undefined;

          // "That conversation already belongs to a session" is not a reason
          // to leave the Agents surface — it CARRIES the answer. The claim
          // lost a race (another tab, or a claim that landed between this
          // listing's fetch and this click), so the workspace the user wanted
          // already exists and the 409 names it. Open it, exactly as the
          // `pane` branch above would have.
          const ownerWorkspaceId = claimConflictWorkspaceId(
            status,
            error instanceof ApiRequestError ? error.body : undefined,
          );
          if (ownerWorkspaceId) {
            // Same reason the success path above invalidates: the panes render
            // off this shared listing, and a workspace that won the race was
            // created by ANOTHER tab — so this tab's cache has never seen it
            // and would not until its own 20s poll fired. More necessary here
            // than on the success path, not less (review finding).
            void mutate(isAgentWorkspacesKey);
            selectConversation({
              sessionId: ownerWorkspaceId,
              conversationId: target.conversationId,
              agentId: target.agentPageId,
            });
            return;
          }

          // Same split `useResolvedConversation.ts` uses for an opportunistic
          // session spawn: QUOTA is worth interrupting the user for (they
          // have the capability and simply ran out of allowance); every
          // other refusal degrades silently into the exact behavior this
          // row had before claiming existed.
          const refusal = classifySpawnRefusal(status, error instanceof Error ? error.message : null);
          console.warn('Session claim refused; falling back:', error);
          if (refusal.kind === 'quota') {
            toast.error('Workspace unavailable — opening as before', { description: refusal.message });
          }
          navigateFallback(target.fallback);
        } finally {
          setClaimingId(null);
        }
        return;
      }
      case 'unavailable':
        toast.info("This conversation can't be opened here yet.");
        return;
    }
  };

  if (isLoading && !data) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
        Loading past conversations…
      </div>
    );
  }

  // A full-screen error only when there is truly nothing to show (the very
  // first fetch failed). A failed Next/Prev fetch, with `keepPreviousData`,
  // still has the last successful page in `data` — that's handled below by
  // an inline notice instead, so Prev/Next stay usable rather than stranding
  // the user on a dead end.
  if (error && !data) {
    return (
      <EmptyState
        title="Couldn't load past conversations"
        description="Something went wrong fetching your conversation history."
      />
    );
  }

  const conversations = data?.conversations ?? [];

  // True zero-history: keep the original blank-slate copy rather than an
  // empty list shell. Requires `!hasMore` too — the backend drops
  // now-inaccessible page rows from a drive-scoped listing, so a single
  // response CAN come back empty while more (visible) history still exists
  // a page or two further back; treating that as terminal would strand the
  // user with no way to reach it (review finding). `hasMore` defaults true
  // while `data` is still undefined, so this can't fire ahead of a real
  // answer from the server.
  if (conversations.length === 0 && pageIndex === 0 && !error && !(data?.pagination.hasMore ?? true)) {
    return (
      <EmptyState
        title="Select a session"
        description="Pick a session from the sidebar, or start a new one."
      />
    );
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {error && (
        <div className="border-b border-border bg-destructive/10 px-4 py-2 text-xs text-destructive">
          {"Couldn't load this page — showing the last one loaded. Try Prev/Next again."}
        </div>
      )}
      <div className="flex-1 overflow-y-auto divide-y divide-border">
        {conversations.map((row) => (
          <button
            key={row.conversationId}
            type="button"
            disabled={claimingId !== null}
            onClick={() => void handleRowClick(row)}
            className="flex w-full flex-col items-start gap-0.5 px-4 py-3 text-left transition-colors hover:bg-muted/50 disabled:opacity-50"
          >
            <div className="flex w-full items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-1.5 truncate text-sm font-medium">
                {claimingId === row.conversationId && (
                  <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden="true" />
                )}
                {/* Who the conversation is with, as its orb (Imago maintained edit). */}
                {row.agentPageId === null ? <ImagoOrb size="glyph" className="size-4 shrink-0" /> : <AgentOrb agentId={row.agentPageId} size="glyph" className="size-4 shrink-0" />}
                <span className="truncate">{rowLabel(row)}</span>
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {formatDistanceToNow(new Date(row.lastMessageAt ?? row.createdAt), { addSuffix: true })}
              </span>
            </div>
            <div className="flex w-full items-center gap-2 text-xs text-muted-foreground">
              <span className="truncate">
                {rowSubtitle(row, !driveId, row.driveId ? driveNameById.get(row.driveId) : undefined)}
              </span>
              {row.sessionEndedAt && (
                <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase tracking-wide">
                  Ended
                </span>
              )}
            </div>
          </button>
        ))}
      </div>
      <div className="flex items-center justify-between border-t border-border px-4 py-2">
        <button
          type="button"
          disabled={pageIndex === 0}
          onClick={() => setPageIndex((i) => Math.max(0, i - 1))}
          className={cn(
            'flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:hover:text-muted-foreground',
          )}
        >
          <ChevronLeft className="size-4" /> Prev
        </button>
        <button
          type="button"
          // `isValidating` also covers a fetch already in flight: without it,
          // a fast double-click both reads the same (not-yet-updated)
          // `data.pagination.nextCursor` before the first click's fetch
          // resolves, pushing that identical cursor onto `cursorStack` twice
          // and silently skipping a real page of history.
          disabled={!data?.pagination.hasMore || isValidating}
          onClick={() => {
            const nextCursor = data?.pagination.nextCursor;
            if (!nextCursor) return;
            setCursorStack((stack) => {
              const next = stack.slice(0, pageIndex + 1);
              next.push(nextCursor);
              return next;
            });
            setPageIndex((i) => i + 1);
          }}
          className={cn(
            'flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:hover:text-muted-foreground',
          )}
        >
          Next <ChevronRight className="size-4" />
        </button>
      </div>
    </div>
  );
}
