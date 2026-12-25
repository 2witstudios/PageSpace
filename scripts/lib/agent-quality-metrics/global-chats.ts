/**
 * The two reads the metrics script makes of the account's own assistant
 * threads. They are defined here, not in the SDK: the script is their only
 * caller, so they stay out of the published package.
 *
 * Both routes admit a key only when it speaks for the whole account
 * (`apps/web/src/lib/auth/account-level-read.ts`).
 */
import { z } from 'zod';
import type { PageSpaceClient } from '../../../packages/sdk/src/index.js';
import { defineOperation } from '../../../packages/sdk/src/registry/define.js';
import { conversationMessageSchema } from '../../../packages/sdk/src/operations/conversations.js';
import type { MetricsClient } from './collect';

export const listGlobalChats = defineOperation({
  name: 'globalChats.list',
  method: 'GET',
  path: '/api/ai/global',
  inputSchema: z.strictObject({
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().optional(),
  }),
  outputSchema: z.object({
    conversations: z.array(
      z.object({
        id: z.string(),
        type: z.string().optional(),
        contextId: z.string().nullable().optional(),
        createdAt: z.string(),
        lastMessageAt: z.string().nullable(),
      }),
    ),
    pagination: z.object({ hasMore: z.boolean(), nextCursor: z.string().nullable() }),
  }),
  requiredScope: 'account',
  description: "List the account's own assistant threads, most recent first.",
});

export const readGlobalChat = defineOperation({
  name: 'globalChats.read',
  method: 'GET',
  path: '/api/ai/global/:conversationId/messages',
  inputSchema: z.strictObject({
    conversationId: z.string(),
    limit: z.number().int().min(1).max(200).optional(),
    cursor: z.string().optional(),
    direction: z.enum(['before', 'after']).optional(),
  }),
  outputSchema: z.object({
    messages: z.array(conversationMessageSchema),
    pagination: z.object({ hasMore: z.boolean(), nextCursor: z.string().nullable() }),
  }),
  requiredScope: 'account',
  description: 'Read one of those threads as canonical message parts.',
});

export function metricsClient(client: PageSpaceClient): MetricsClient {
  return {
    agents: client.agents,
    conversations: client.conversations,
    globalChats: {
      list: (input) => client.invoke(listGlobalChats, input),
      read: (input) => client.invoke(readGlobalChat, input),
    },
  };
}
