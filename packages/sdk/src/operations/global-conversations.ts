/**
 * Global-assistant conversations: `globalConversations.list`,
 * `globalConversations.read`. The global assistant's threads belong to the
 * user, not to an agent page, so `conversations.*` (which is keyed by an agent
 * page id) cannot reach them. Until these existed the only read path was a
 * signed-in browser session, which made the assistant people use most the one
 * whose transcripts no script, CLI or agent could read.
 *
 * Route-verified against `apps/web/src/app/api/ai/global/route.ts` GET
 * (paginated branch) and `.../global/[id]/messages/route.ts` GET. Both admit an
 * `mcp` key only when it speaks for the whole account (an all-drives key): a
 * transcript can quote any drive, so a drive-scoped key is refused with 403
 * `token_scope_refused` (`apps/web/src/lib/auth/account-level-read.ts`).
 * Messages use the same canonical `parts` shape as `conversations.read`.
 */
import { z } from 'zod';
import { defineOperation } from '../registry/define.js';
import { conversationMessageSchema } from './conversations.js';

const globalConversationSummarySchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  type: z.string(),
  contextId: z.string().nullable(),
  lastMessageAt: z.string().nullable(),
  createdAt: z.string(),
});

export const listGlobalConversations = defineOperation({
  name: 'globalConversations.list',
  method: 'GET',
  path: '/api/ai/global',
  inputSchema: z.strictObject({
    // No `paginated` flag: the route serves a key its paginated shape always
    // (the bare-array shape is a legacy of the web client only).
    // Route clamps limit to 1-100 (default 20).
    limit: z.number().int().min(1).max(100).optional(),
    /** Opaque: a previous page's `pagination.nextCursor`. */
    cursor: z.string().optional(),
  }),
  outputSchema: z.object({
    conversations: z.array(globalConversationSummarySchema),
    pagination: z.object({
      hasMore: z.boolean(),
      nextCursor: z.string().nullable(),
      limit: z.number(),
    }),
  }),
  requiredScope: 'account',
  description:
    "List your global-assistant conversations (most recent first), cursor-paginated. Needs a key with access to all drives; a drive-scoped key is refused.",
});

export const readGlobalConversation = defineOperation({
  name: 'globalConversations.read',
  method: 'GET',
  path: '/api/ai/global/:conversationId/messages',
  inputSchema: z.strictObject({
    conversationId: z.string(),
    // Route clamps limit to 1-200 (default 50).
    limit: z.number().int().min(1).max(200).optional(),
    cursor: z.string().optional(),
    direction: z.enum(['before', 'after']).optional(),
  }),
  outputSchema: z.object({
    messages: z.array(conversationMessageSchema),
    conversationId: z.string().optional(),
    pagination: z.object({
      hasMore: z.boolean(),
      nextCursor: z.string().nullable(),
      prevCursor: z.string().nullable(),
      limit: z.number(),
      direction: z.enum(['before', 'after']),
    }),
  }),
  requiredScope: 'account',
  description:
    'Read one of your global-assistant conversations as canonical UIMessage `parts` arrays (text and tool calls), cursor-paginated (default: 50 most recent, oldest-first order). Needs a key with access to all drives.',
});
