/**
 * Pull transcripts through the PageSpace SDK: every page agent the credential
 * can reach (`agents.listMultiDrive` → `conversations.list` → `conversations.read`)
 * and, with an all-drives key, the global assistant (`global-chats.ts`).
 *
 * The client is structural (`MetricsClient`) so tests hand in a fake and the
 * entry script hands in one built on a real `PageSpaceClient`. Message pages are walked
 * newest-to-oldest with the read cursor and returned oldest-first.
 */
import type { Transcript, TranscriptMessage } from './metrics';

interface MessagePage {
  messages: TranscriptMessage[];
  pagination: { hasMore: boolean; nextCursor: string | null };
}

export interface MetricsClient {
  agents: {
    listMultiDrive(input: { includeTools?: boolean; groupByDrive?: boolean }): Promise<{
      agents?: Array<{ id: string; title: string | null; aiModel: string; driveName: string; enabledTools?: string[] }>;
    }>;
  };
  conversations: {
    list(input: { agentId: string; page?: number; pageSize?: number }): Promise<{
      conversations: Array<{ id: string; updatedAt: string }>;
      pagination: { hasMore: boolean };
    }>;
    read(input: { agentId: string; conversationId: string; limit?: number; cursor?: string; direction?: 'before' | 'after' }): Promise<MessagePage>;
  };
  globalChats: {
    list(input: { limit?: number; cursor?: string }): Promise<{
      /** `contextId` is the agent page of a `type: 'page'` chat. */
      conversations: Array<{ id: string; type?: string; contextId?: string | null; createdAt: string; lastMessageAt: string | null }>;
      pagination: { hasMore: boolean; nextCursor: string | null };
    }>;
    read(input: { conversationId: string; limit?: number; cursor?: string; direction?: 'before' | 'after' }): Promise<MessagePage>;
  };
}

export interface CollectOptions {
  /** ISO date: only conversations active at or after it. */
  since?: string;
  /** ISO date: only conversations last active before it. */
  until?: string;
  includeGlobal?: boolean;
  /** Only these agent page ids (default: every reachable agent). */
  agentIds?: string[];
  /** Stop after this many conversations per agent (newest first). */
  maxPerAgent?: number;
  concurrency?: number;
  onWarning?: (message: string) => void;
  onProgress?: (message: string) => void;
}

const PAGE_SIZE = 200;

const inWindow = (date: string | null | undefined, options: CollectOptions): boolean => {
  if (!date) return !options.since;
  if (options.since && date < options.since) return false;
  if (options.until && date >= options.until) return false;
  return true;
};

async function readAll(read: (cursor?: string) => Promise<MessagePage>): Promise<TranscriptMessage[]> {
  const pages: TranscriptMessage[][] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await read(cursor);
    pages.unshift(page.messages);
    if (!page.pagination.hasMore || !page.pagination.nextCursor) break;
    cursor = page.pagination.nextCursor;
  }
  return pages.flat();
}

async function pool<T, R>(items: T[], concurrency: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function collectTranscripts(client: MetricsClient, options: CollectOptions = {}): Promise<Transcript[]> {
  const warn = options.onWarning ?? (() => {});
  const progress = options.onProgress ?? (() => {});
  const concurrency = options.concurrency ?? 4;

  const listed = await client.agents.listMultiDrive({ includeTools: true, groupByDrive: false });
  const agents = (listed.agents ?? []).filter((a) => !options.agentIds || options.agentIds.includes(a.id));
  progress(`${agents.length} agents`);

  const perAgent = await pool(agents, concurrency, async (agent) => {
    const ids: string[] = [];
    try {
      for (let page = 0; ; page += 1) {
        const result = await client.conversations.list({ agentId: agent.id, page, pageSize: PAGE_SIZE });
        for (const c of result.conversations) if (inWindow(c.updatedAt, options)) ids.push(c.id);
        // Newest first: once a page ends before `since`, older pages are out of the window too.
        const oldest = result.conversations.at(-1)?.updatedAt;
        if (!result.pagination.hasMore || (options.since && oldest && oldest < options.since)) break;
        if (options.maxPerAgent && ids.length >= options.maxPerAgent) break;
      }
    } catch (error) {
      warn(`agent ${agent.id} (${agent.title ?? 'untitled'}): could not list conversations: ${describe(error)}`);
      return [];
    }
    const chosen = options.maxPerAgent ? ids.slice(0, options.maxPerAgent) : ids;
    const transcripts: Transcript[] = [];
    for (const conversationId of chosen) {
      try {
        const messages = await readAll((cursor) =>
          client.conversations.read({ agentId: agent.id, conversationId, limit: PAGE_SIZE, ...(cursor && { cursor, direction: 'before' as const }) }),
        );
        transcripts.push({
          id: conversationId,
          source: 'page',
          agentId: agent.id,
          agentTitle: agent.title ?? 'Untitled agent',
          model: agent.aiModel || 'unknown',
          driveName: agent.driveName,
          enabledTools: agent.enabledTools ?? [],
          messages,
        });
      } catch (error) {
        warn(`conversation ${conversationId} on agent ${agent.id}: could not read: ${describe(error)}`);
      }
    }
    progress(`${agent.title ?? agent.id}: ${transcripts.length} conversations`);
    return transcripts;
  });

  const all = perAgent.flat();
  if (!options.includeGlobal) return all;

  // The account listing also holds the chats on the person's own assistant page. That page is one of
  // the listed agents, so those chats belong to the pass above, with its limits and its agent filter.
  const listedAgentIds = new Set((listed.agents ?? []).map((agent) => agent.id));
  const belongsToListedAgent = (c: { type?: string; contextId?: string | null }): boolean =>
    c.type === 'page' && !!c.contextId && listedAgentIds.has(c.contextId);

  try {
    const ids: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await client.globalChats.list({ limit: 100, ...(cursor && { cursor }) });
      for (const c of page.conversations) {
        if (!belongsToListedAgent(c) && inWindow(c.lastMessageAt ?? c.createdAt, options)) ids.push(c.id);
      }
      const oldest = page.conversations.at(-1);
      const oldestDate = oldest ? oldest.lastMessageAt ?? oldest.createdAt : undefined;
      if (!page.pagination.hasMore || !page.pagination.nextCursor || (options.since && oldestDate && oldestDate < options.since)) break;
      cursor = page.pagination.nextCursor;
    }
    const globals = await pool(ids, concurrency, async (conversationId) => {
      try {
        const messages = await readAll((c) =>
          client.globalChats.read({ conversationId, limit: PAGE_SIZE, ...(c && { cursor: c, direction: 'before' as const }) }),
        );
        const transcript: Transcript = {
          id: conversationId,
          source: 'global',
          agentId: null,
          agentTitle: 'Global assistant',
          // The model is chosen per turn and not part of the transcript.
          model: 'global (per-turn)',
          driveName: null,
          enabledTools: [],
          messages,
        };
        return transcript;
      } catch (error) {
        warn(`global conversation ${conversationId}: could not read: ${describe(error)}`);
        return null;
      }
    });
    progress(`global assistant: ${ids.length} conversations`);
    return [...all, ...globals.filter((t): t is Transcript => t !== null)];
  } catch (error) {
    warn(`global assistant conversations skipped (needs a key with access to all drives): ${describe(error)}`);
    return all;
  }
}
