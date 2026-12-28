import { tool } from 'ai';
import { z } from 'zod';
import { db } from '@pagespace/db/db';
import { and, eq, inArray } from '@pagespace/db/operators';
import { pages } from '@pagespace/db/schema/core';
import { canUserViewPage } from '@pagespace/lib/permissions/permissions';
import { loggers } from '@pagespace/lib/logging/logger-config';
import type { ToolExecutionContext } from '../core/types';
import { toolActor } from './tool-actor';
import {
  decideBinding,
  decideWatchExpiry,
  decideWatchTarget,
  formatOwnerLocalTime,
  type Binding,
  type Decision,
} from '@/lib/wakeups/wakeup-policy';
import {
  cancelWakeup,
  createWakeup,
  createWatch,
  listWakeups,
  loadBoundConversation,
} from '@/lib/wakeups/wakeup-service';
import { QUIET_TEXT } from '@/lib/wakeups/wakeup-display';
import type { WatchBar } from '@/lib/wakeups/wakeup-shared';
import { watchBar } from '@/lib/wakeups/watching-agents';
import { agentsCanBeAddedTo } from '@pagespace/lib/agents/agent-drive-reach';

const logger = loggers.ai.child({ module: 'wakeup-tools' });

type Refusal = { success: false; error: string };
const refusal = (error: string): Refusal => ({ success: false, error });

/** What a barred agent is told, with a way out only where there is one. */
async function barText(bar: WatchBar, driveId: string): Promise<string> {
  if (bar === 'in-trash') return 'The drive of those pages, or your own, is in the trash, so you cannot watch them.';
  if (bar === 'imago-off') return 'The user has turned Imago off in the drive of those pages, so you cannot watch them.';
  if (bar === 'not-their-imago') return 'An Imago works only for the person it belongs to, so it cannot watch pages for this user.';
  const outside = 'This agent is not in the drive of those pages.';
  return (await agentsCanBeAddedTo([driveId])) ? `${outside} Someone who manages that drive can add it there; then watch them.` : outside;
}

/** The agent this turn speaks for: an AI_CHAT page, or null for the global assistant. */
function agentOf(ctx: ToolExecutionContext): string | null {
  return ctx.chatSource?.type === 'page' ? (ctx.chatSource.agentPageId ?? null) : null;
}

/**
 * A drive-scoped credential cannot schedule. A wakeup is delivered later as the owner with NO credential ceiling
 * (an unattended run under the signed dispatch), so a prompt scheduled through a token confined to drive A would
 * run with the owner's full reach. Refusing keeps the ceiling a ceiling; a session or an unscoped token schedules.
 */
const SCOPED_REFUSAL =
  'Wakeups and watches cannot be scheduled from a drive-scoped token: they run later with your full account, beyond this token\'s drives. Schedule them from the app or an unscoped token.';

/**
 * The same for an unattended run confined to some drives (a workflow's or a trigger's): what it schedules is delivered
 * without that confinement, so it may not schedule at all.
 */
const CONFINED_RUN_REFUSAL =
  'Wakeups and watches cannot be scheduled from a scheduled or triggered run: they run later with the person\'s full account, beyond this run\'s drives. Schedule them from a chat, or give this agent its own workflow or trigger.';

/** Bind to the turn's own conversation, as its owner (see `decideBinding`). */
async function bindToTurn(ctx: ToolExecutionContext): Promise<Decision<Binding>> {
  if (ctx.mcpAllowedDriveIds && ctx.mcpAllowedDriveIds.length > 0) return { ok: false, refusal: SCOPED_REFUSAL };
  const actor = toolActor(ctx);
  if (actor.via === 'automation' && actor.scope.kind === 'drives') return { ok: false, refusal: CONFINED_RUN_REFUSAL };
  const conversation = ctx.conversationId ? await loadBoundConversation(ctx.conversationId) : null;
  return decideBinding({
    userId: ctx.userId,
    agentPageId: agentOf(ctx),
    conversationId: ctx.conversationId,
    conversation,
  });
}

async function agentDriveId(agentPageId: string | null): Promise<string | null> {
  if (!agentPageId) return null;
  const [row] = await db.select({ driveId: pages.driveId }).from(pages).where(eq(pages.id, agentPageId)).limit(1);
  return row?.driveId ?? null;
}

function contextOf(context: unknown): ToolExecutionContext {
  const ctx = context as ToolExecutionContext | undefined;
  if (!ctx?.userId) throw new Error('User authentication required');
  return ctx;
}

/**
 * Wakeups and watches (epic Agent Sleep, SLP-1): an agent schedules a future
 * turn for itself into THIS conversation, or watches pages and is woken once
 * per burst of changes. Delivered by the `/api/cron/agent-wakeups` cron as the
 * conversation's owner; the owner sees and cancels them in agent settings and
 * in the conversation.
 */
export const wakeupTools = {
  schedule_wakeup: tool({
    description: `Schedule a future turn for yourself in THIS conversation — like setting a reminder to check back. When it fires, a message marked "Scheduled wakeup" arrives here carrying your prompt, and you act on it then (the user sees your reply in this same thread).

Use it when the user asks you to check back later, follow up, or remind them; or when you are waiting on something (a deploy, a reply, a deadline) and should look again later.

Give exactly one of delaySeconds (at least 60, at most 90 days) or at (a date/time: ISO 8601, or natural language like "tomorrow 9am", read in the user's timezone). The prompt is the note your future self will read, so make it self-contained: say what to check and what to do. Returns the wakeup id and the fire time in the user's local time. Limit: 20 pending wakeups and watches per agent.`,
    inputSchema: z.object({
      delaySeconds: z.number().int().optional().describe('Seconds from now (≥ 60, ≤ 90 days). Give this OR at.'),
      at: z.string().optional().describe('When to wake: ISO 8601 ("2026-12-01T09:00:00"), or natural language ("tomorrow at 9am"). Read in the user\'s timezone. Give this OR delaySeconds.'),
      prompt: z.string().min(1).max(4000).describe('The note your future self acts on when this fires. Self-contained: what to check, what to do.'),
    }),
    execute: async ({ delaySeconds, at, prompt }, { experimental_context }) => {
      const ctx = contextOf(experimental_context);
      const binding = await bindToTurn(ctx);
      if (!binding.ok) return refusal(binding.refusal);

      const created = await createWakeup({
        ...binding.value,
        driveId: await agentDriveId(binding.value.agentPageId),
        prompt,
        delaySeconds,
        at,
        timezone: ctx.timezone ?? null,
        createdBy: 'agent',
      });
      if (!created.ok) return refusal(created.refusal);

      const wakeup = created.value;
      const local = formatOwnerLocalTime(wakeup.fireAt as Date, ctx.timezone);
      logger.info('Wakeup scheduled', { wakeupId: wakeup.id, conversationId: wakeup.conversationId });
      return {
        success: true,
        wakeupId: wakeup.id,
        fireAt: (wakeup.fireAt as Date).toISOString(),
        fireAtLocal: local,
        summary: `Scheduled. I'll wake up in this conversation on ${local}.`,
      };
    },
  }),

  watch: tool({
    description: `Watch pages, folders or a task list, and get woken in THIS conversation when they change. Changes inside a 2-minute window are batched into ONE wakeup whose message lists who changed what, followed by your prompt. Your own edits never wake you.

Give exactly one of pageIds, folderIds (everything inside those folders, at any depth) or taskListId (the task list and its tasks). All targets must be in one drive. operations narrows what counts (create, update, delete, trash, restore, move, reorder, rollback); omit it to count every change. The watch stays active after firing (at most 24 times a day) until it expires — after expiresIn (seconds, or "12h", "3d", "2w"; default 7 days, at most 90) — or is cancelled.`,
    inputSchema: z.object({
      pageIds: z.array(z.string()).optional().describe('Pages to watch.'),
      folderIds: z.array(z.string()).optional().describe('Folders to watch, including everything inside them.'),
      taskListId: z.string().optional().describe('A task list page to watch, including its tasks.'),
      operations: z.array(z.string()).optional().describe('Only these operations count, e.g. ["update", "create"]. Omit for all.'),
      prompt: z.string().min(1).max(4000).describe('What to do when the watch fires, e.g. "Summarise the changes and flag anything blocking the launch."'),
      expiresIn: z.union([z.number(), z.string()]).optional().describe('How long the watch lasts: seconds, or "12h", "3d", "2w". Default 7 days, at most 90.'),
    }),
    execute: async ({ pageIds, folderIds, taskListId, operations, prompt, expiresIn }, { experimental_context }) => {
      const ctx = contextOf(experimental_context);
      const binding = await bindToTurn(ctx);
      if (!binding.ok) return refusal(binding.refusal);

      const target = decideWatchTarget({ pageIds, folderIds, taskListId, operations });
      if (!target.ok) return refusal(target.refusal);
      const expiry = decideWatchExpiry(expiresIn, new Date());
      if (!expiry.ok) return refusal(expiry.refusal);

      const ids = target.value.ids;
      const rows = await db
        .select({ id: pages.id, title: pages.title, type: pages.type, driveId: pages.driveId })
        .from(pages)
        .where(and(inArray(pages.id, ids), eq(pages.isTrashed, false)));
      const byId = new Map(rows.map((row) => [row.id, row]));
      const actor = toolActor(ctx);
      for (const id of ids) {
        const row = byId.get(id);
        // Missing and forbidden read alike, so a watch cannot probe for pages it may not see.
        if (!row || !(await canUserViewPage(actor, id))) return refusal(`Page ${id} was not found, or you cannot view it.`);
        if (target.value.family === 'folders' && row.type !== 'FOLDER') return refusal(`"${row.title}" is not a folder; watch it with pageIds instead.`);
        if (target.value.family === 'taskList' && row.type !== 'TASK_LIST') return refusal(`"${row.title}" is not a task list.`);
      }
      const drives = new Set(rows.map((row) => row.driveId));
      if (drives.size !== 1) return refusal('All watched targets must be in one drive. Create one watch per drive.');
      const [driveId] = drives;
      const bar = await watchBar(binding.value, driveId);
      if (bar) return refusal(await barText(bar, driveId));

      const titles = ids.map((id) => byId.get(id)?.title ?? id);
      const created = await createWatch({
        ...binding.value,
        driveId,
        prompt,
        expiresAt: expiry.value,
        createdBy: 'agent',
        watch: {
          ...(target.value.family === 'pages' ? { pageIds: ids } : {}),
          ...(target.value.family === 'folders' ? { folderIds: ids } : {}),
          ...(target.value.family === 'taskList' ? { taskListId: ids[0] } : {}),
          ...(target.value.operations ? { operations: target.value.operations } : {}),
          targetTitles: titles,
        },
      });
      if (!created.ok) return refusal(created.refusal);

      const expiresLocal = formatOwnerLocalTime(expiry.value, ctx.timezone);
      logger.info('Watch created', { wakeupId: created.value.id, family: target.value.family });
      return {
        success: true,
        watchId: created.value.id,
        watching: titles,
        expiresAt: expiry.value.toISOString(),
        expiresAtLocal: expiresLocal,
        summary: `Watching ${titles.map((t) => `"${t}"`).join(', ')} until ${expiresLocal}. I'll be woken here once per burst of changes.`,
      };
    },
  }),

  list_wakeups: tool({
    description: 'List your pending wakeups and active watches for this user: when each fires next (or what a watch observes, and why it is quiet if it gets no changes now), its prompt, and whether it belongs to this conversation. Use the ids with cancel_wakeup.',
    inputSchema: z.object({}),
    execute: async (_input, { experimental_context }) => {
      const ctx = contextOf(experimental_context);
      const items = await listWakeups({ userId: ctx.userId, agentPageId: agentOf(ctx) });
      return {
        success: true,
        count: items.length,
        wakeups: items.map((item) => ({
          id: item.id,
          kind: item.kind === 'at' ? 'wakeup' : 'watch',
          prompt: item.prompt,
          createdBy: item.createdBy,
          nextFire: item.fireAt ? formatOwnerLocalTime(new Date(item.fireAt), ctx.timezone) : null,
          watching: item.watchTarget,
          quiet: item.quiet && QUIET_TEXT[item.quiet],
          expires: item.expiresAt ? formatOwnerLocalTime(new Date(item.expiresAt), ctx.timezone) : null,
          inThisConversation: item.conversationId === ctx.conversationId,
          conversationTitle: item.conversationTitle,
        })),
      };
    },
  }),

  cancel_wakeup: tool({
    description: 'Cancel one of your pending wakeups or active watches by id (from list_wakeups or the id schedule_wakeup/watch returned). Nothing fires after a cancel.',
    inputSchema: z.object({
      wakeupId: z.string().min(1).describe('The wakeup or watch id.'),
    }),
    execute: async ({ wakeupId }, { experimental_context }) => {
      const ctx = contextOf(experimental_context);
      const outcome = await cancelWakeup({ userId: ctx.userId, wakeupId, agentPageId: agentOf(ctx) });
      if (!outcome.cancelled) {
        return refusal(
          outcome.reason === 'not_pending'
            ? 'That wakeup already fired, expired or was cancelled.'
            : 'No pending wakeup or watch with that id for this agent.',
        );
      }
      return { success: true, wakeupId, summary: outcome.wakeup.kind === 'watch' ? 'Watch cancelled.' : 'Wakeup cancelled.' };
    },
  }),
};
