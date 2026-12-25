/**
 * Pull transcripts through the PageSpace SDK: every page agent the credential
 * can reach (`agents.listMultiDrive` → `conversations.list` → `conversations.read`),
 * the person's own Imago page included.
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
}

export interface CollectOptions {
  /** ISO date: only conversations active at or after it. */
  since?: string;
  /** ISO date: only conversations last active before it. */
  until?: string;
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

  return perAgent.flat();
}
