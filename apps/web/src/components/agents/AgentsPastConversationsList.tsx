'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from '@/imago/retained-adapters/navigation';
import { formatDistanceToNow } from 'date-fns';
import { ChevronLeft, ChevronRight, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import useSWR, { useSWRConfig } from 'swr';

import { AgentOrb } from '@/imago/ui/metal/agent-orb/agent-orb';
import { ImagoOrb } from '@/imago/ui/metal/imago-orb/imago-orb';
import { fetchWithAuth } from '@/lib/auth/auth-fetch';
import { buildAgentSelectionUrl, type AgentSelection } from '@/lib/agents/agent-selection';
import { agentSelectionAddress } from '@/stores/agents/agent-selection-address';
import { useAgentSurfaceStore } from '@/stores/agents/useAgentSurfaceStore';
import { useDriveStore } from '@/hooks/useDrive';
import { stillHere } from '@/imago/retained-adapters/still-here';
import { claimPastConversation } from './claim-past-conversation';
import { useImagoPageId } from '@/imago/ui/chat/use-chat-data/use-chat-data';
import { openWithoutSession } from './open-without-session';
import { resolveNavigationTarget } from '@/components/agents/resolveNavigationTarget';
import { isAgentWorkspacesKey } from '@/components/agents/panes/workspace-conversations';
// The row/response shapes come from the ONE shared declaration of this
// endpoint's wire contract. This file used to keep its own `PastConversationDTO`
// copy, which said `sessionId` where the server says `workspaceId` — see
// `past-conversation-dto.ts` for why that compiled and what it broke.
import type {
  PastConversationDTO,
  PastConversationsResponseDTO,
} from '@/lib/agent-workspaces/past-conversation-dto';

const PAGE_SIZE = 20;

async function conversationsFetcher(url: string): Promise<PastConversationsResponseDTO> {
  const response = await fetchWithAuth(url);
  if (!response.ok) throw new Error(`Failed to list conversations (${response.status})`);
  return response.json();
}

function buildKey(driveId: string | undefined, cursor: string | null): string {
  const params = new URLSearchParams();
  if (driveId) {
    params.set('driveId', driveId);
    // Global Assistant conversations belong to no drive, so every drive's Console lists them.
    params.set('includeAssistant', '1');
  }
  params.set('limit', String(PAGE_SIZE));
  if (cursor) params.set('cursor', cursor);
  return `/api/agent-workspaces/conversations?${params.toString()}`;
}

/** A chat on the viewer's own Imago page reads as any other Imago chat. */
const isImagoChat = (row: PastConversationDTO, imagoPageId: string | null): boolean =>
  row.type === 'global' || (row.type === 'page' && row.agentPageId !== null && row.agentPageId === imagoPageId);

function rowLabel(row: PastConversationDTO, imagoPageId: string | null): string {
  if (row.title) return row.title;
  if (isImagoChat(row, imagoPageId)) return 'Imago chat';
  if (row.type === 'page') return row.pageTitle ?? 'Untitled conversation';
  if (row.type === 'client') return 'API conversation';
  return 'Untitled conversation';
}

function rowSubtitle(row: PastConversationDTO, imagoPageId: string | null, showDrive: boolean, driveName: string | undefined): string {
  const parts: string[] = [];
  if (isImagoChat(row, imagoPageId)) parts.push('Imago');
  else if (row.type === 'client') parts.push('Created via API');
  else if (row.pageTitle) parts.push(row.pageTitle);
  if (showDrive && driveName) parts.push(driveName);
  return parts.join(' · ');
}

const CANNOT_OPEN = "This conversation can't be opened here.";

/** The Console the viewer is in now, as addresses for the router: it has no scope once its pane has gone. */
function consoleAddress(): (selection: AgentSelection) => string {
  const { driveId, consolePath } = useAgentSurfaceStore.getState();
  return (selection) =>
    agentSelectionAddress(buildAgentSelectionUrl({ driveId, ...selection }), driveId, consolePath ?? '/');
}

const pagerClass =
  'flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:hover:text-muted-foreground';

/**
 * The Console pane's history, under its sessions while none is open: every
 * past conversation the requester owns, newest first, cursor-paginated. Each
 * page is its own SWR key (`cursor` is part of the key) — already-visited
 * pages replay from cache instead of refetching, and a new cursor's fetch can
 * never race or clobber a different cursor's cached state.
 */
export default function AgentsPastConversationsList({ driveId }: { driveId?: string }) {
  const { mutate } = useSWRConfig();
  const router = useRouter();
  const selectConversation = useAgentSurfaceStore((state) => state.selectConversation);
  const drives = useDriveStore((state) => state.drives);
  const imagoPageId = useImagoPageId();

  const [cursorStack, setCursorStack] = useState<Array<string | null>>([null]);
  const [pageIndex, setPageIndex] = useState(0);
  const cursor = cursorStack[pageIndex];
  // Guards against a double-click spawning two sessions for the same row —
  // the second claim would lose the race, 409, and have its session rolled
  // back server-side. Also drives the row's disabled/spinner state.
  const [claimingId, setClaimingId] = useState<string | null>(null);

  const { data, error, isLoading, isValidating, mutate: retry } = useSWR<PastConversationsResponseDTO>(
    buildKey(driveId, cursor),
    conversationsFetcher,
    {
      revalidateOnFocus: false,
      // A failed Next/Prev fetch must not strand the user on a dead-end
      // error with no way back: keeping the last successful page's data
      // visible means the list and Prev/Next stay usable while an inline
      // notice covers the failed request.
      keepPreviousData: true,
    },
  );

  const driveNameById = useMemo(() => new Map(drives.map((d) => [d.id, d.name])), [drives]);

  // A claim can take seconds. A viewer who has opened something else meanwhile stays there.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const handleRowClick = async (row: PastConversationDTO, useHomeForSession = false, addressOf = consoleAddress()) => {
    const target = resolveNavigationTarget(row, driveId, imagoPageId);
    switch (target.kind) {
      case 'pane':
        selectConversation({ sessionId: target.sessionId, conversationId: target.conversationId, agentId: target.agentId });
        return;
      case 'unavailable':
        toast.info(CANNOT_OPEN);
        return;
      case 'claimable': {
        if (claimingId) return;
        setClaimingId(target.conversationId);
        const here = stillHere();
        const outcome = await claimPastConversation({
          conversationId: target.conversationId,
          driveId: target.driveId ?? undefined,
          useHomeForSession,
        });
        // The sessions list and the panes read this same shared listing, and
        // neither has seen a session this claim (or another tab's) just made.
        if (outcome.kind === 'opened') void mutate(isAgentWorkspacesKey);
        setClaimingId(null);
        // Use Home for this session is pressed in its toast, which outlives the list.
        if (!here() || (!mounted.current && !useHomeForSession)) return;
        switch (outcome.kind) {
          case 'opened': {
            const opened = { sessionId: outcome.sessionId, conversationId: target.conversationId, agentId: target.agentPageId };
            // Selecting writes to the page that is open; from anywhere else, go to the Console.
            if (mounted.current) selectConversation(opened);
            else router.push(addressOf(opened));
            return;
          }
          case 'default-unavailable':
            toast.error('Your default environment is unavailable', {
              description: 'Open the conversation again to retry.',
              action: { label: 'Use Home for this session', onClick: () => void handleRowClick(row, true, addressOf) },
            });
            return;
          case 'gone':
            toast.info(CANNOT_OPEN);
            void retry();
            return;
          case 'refused': {
            const href = openWithoutSession(target.fallback, outcome.refusal);
            if (href !== null) router.push(href);
            return;
          }
        }
      }
    }
  };

  const conversations = data?.conversations ?? [];
  const hasMore = data?.pagination.hasMore ?? false;
  // The server drops rows the viewer can no longer see, so a page CAN be empty
  // while older conversations remain: only an empty first page with nothing
  // after it means there is no history to show.
  if (data && !error && conversations.length === 0 && pageIndex === 0 && !hasMore) return null;

  return (
    <section aria-label="Past conversations" className="mt-3 border-t border-border px-2 py-3">
      <h2 className="px-2 pb-1 text-xs font-medium text-muted-foreground">Past conversations</h2>
      {isLoading && !data ? (
        <p role="status" className="px-2 py-1 text-xs text-muted-foreground">Loading past conversations…</p>
      ) : null}
      {error ? (
        <div role="alert" className="flex items-center justify-between gap-2 px-2 py-1 text-xs text-destructive">
          <span>{data ? "Couldn't load this page." : "Couldn't load past conversations."}</span>
          <button type="button" onClick={() => void retry()} className="shrink-0 underline">Try again</button>
        </div>
      ) : null}
      <ul>
        {conversations.map((row) => (
          <li key={row.conversationId}>
            <button
              type="button"
              disabled={claimingId !== null}
              onClick={() => void handleRowClick(row)}
              className="flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-muted/50 disabled:opacity-50"
            >
              <span className="flex w-full min-w-0 items-center gap-1.5 text-sm">
                {claimingId === row.conversationId && (
                  <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden="true" />
                )}
                {/* Who the conversation is with, as its orb (Imago maintained edit). */}
                {row.agentPageId === null ? <ImagoOrb size="glyph" className="size-4 shrink-0" /> : <AgentOrb agentId={row.agentPageId} size="glyph" className="size-4 shrink-0" />}
                <span className="truncate">{rowLabel(row, imagoPageId)}</span>
              </span>
              <span className="flex w-full items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="truncate">
                  {rowSubtitle(row, imagoPageId, !driveId, row.driveId ? driveNameById.get(row.driveId) : undefined)}
                </span>
                <span className="shrink-0">
                  {formatDistanceToNow(new Date(row.lastMessageAt ?? row.createdAt), { addSuffix: true })}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {pageIndex > 0 || hasMore ? (
        <div className="flex items-center justify-between px-2 pt-2">
          <button
            type="button"
            disabled={pageIndex === 0}
            onClick={() => setPageIndex((i) => Math.max(0, i - 1))}
            className={pagerClass}
          >
            <ChevronLeft className="size-4" aria-hidden="true" /> Newer
          </button>
          <button
            type="button"
            // `isValidating` also covers a fetch already in flight: without it,
            // a fast double-click both reads the same (not-yet-updated)
            // `data.pagination.nextCursor` before the first click's fetch
            // resolves, pushing that identical cursor onto `cursorStack` twice
            // and silently skipping a real page of history.
            disabled={!hasMore || isValidating}
            onClick={() => {
              const nextCursor = data?.pagination.nextCursor;
              if (!nextCursor) return;
              setCursorStack((stack) => [...stack.slice(0, pageIndex + 1), nextCursor]);
              setPageIndex((i) => i + 1);
            }}
            className={pagerClass}
          >
            Older <ChevronRight className="size-4" aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </section>
  );
}
