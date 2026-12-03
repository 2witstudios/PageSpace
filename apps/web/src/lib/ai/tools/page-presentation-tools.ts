import { tool } from 'ai';
import { z } from 'zod';
import { db } from '@pagespace/db/db';
import { and, eq } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { canUserViewPage } from '@pagespace/lib/permissions/permissions';
import type { PagePresentationResult } from '@pagespace/lib/client-safe';
import type { ToolExecutionContext } from '../core/types';
import { canActorViewPage, toolActor } from './actor-permissions';
import { authorizeGridSource } from '../chat-pipeline/presentation-host';
import { placePagePaneForConversation } from '@/lib/agent-workspaces/workspace-node-placement';

const inputSchema = z.object({ pageId: z.string().min(1).max(200) });
const unavailable = { error: 'The page is unavailable to present in this chat.' };

export const pagePresentationTools = {
  show_page: tool({
    description: 'Attach a PageSpace page preview directly to the chat. Use this to show the user a document, task, or other page. Supply a real pageId from your page tools.',
    inputSchema,
    execute: ({ pageId }, options) => present('preview', pageId, options.experimental_context),
  }),
  open_page_in_tab: tool({
    description: 'Send a request to open a PageSpace page in a new background app tab. The chat stays open. Supply a real pageId from your page tools.',
    inputSchema,
    execute: ({ pageId }, options) => present('tab', pageId, options.experimental_context),
  }),
  open_page_pane: tool({
    description: 'Place a PageSpace page in this workspace grid or focus its existing pane. Supply a real pageId from your page tools.',
    inputSchema: inputSchema.extend({ title: z.string().optional() }),
    execute: ({ pageId }, options) => present('pane', pageId, options.experimental_context),
  }),
};

async function present(
  presentation: PagePresentationResult['presentation'],
  pageId: string,
  context: unknown,
): Promise<PagePresentationResult | { error: string }> {
  const turn = context as ToolExecutionContext | undefined;
  if (!turn?.presentationHost) return unavailable;
  if (presentation === 'pane' && !turn.presentationHost.grid) return unavailable;
  const viewer = toolActor(turn);
  if (!(await canActorViewPage(turn, pageId)) || !(await canUserViewPage(viewer, pageId))) return unavailable;

  const [page] = await db.select({ id: pages.id }).from(pages)
    .where(and(eq(pages.id, pageId), eq(pages.isTrashed, false))).limit(1);
  if (!page) return unavailable;

  if (presentation === 'preview') return { presentation, pageId };
  if (presentation === 'tab') return { presentation, pageId };

  const { grid } = turn.presentationHost;
  if (!grid || !turn.conversationId) return unavailable;
  const source = { ...grid, conversationId: turn.conversationId };
  if (!(await authorizeGridSource(source, viewer))) return unavailable;
  const placed = await placePagePaneForConversation({ ...source, pageId, viewer });
  return placed ? { presentation, workspaceId: grid.workspaceId, ...placed } : { error: 'The page could not be placed in the workspace grid.' };
}
