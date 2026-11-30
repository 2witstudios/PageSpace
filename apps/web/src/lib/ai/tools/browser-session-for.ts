/**
 * The browser session an agent's tool call operates, and WHO it is billed to (WAL-2, review #2760
 * P1; pinned by review 5407898542 P2-1): the session is keyed to the conversation's owner and
 * agent, but its compute is recorded under and capped against `actorId` — the person whose turn
 * this is (`ctx.userId`) — never the session owner.
 */
import { deriveBrowserMachineId, deriveBrowserSessionId } from '@pagespace/browser-worker/derive-browser-session-id';
import type { SandboxActorContext } from '@pagespace/lib/services/sandbox/tool-runners';
import type { BrowserBilling } from './browser-metering-adapter';

export function browserSessionFor(ctx: Pick<SandboxActorContext, 'userId' | 'tenantId' | 'driveId' | 'ownerId' | 'conversationId' | 'agentPageId' | 'automationRef'>): { sessionId: string; machineId: string; agentId: string; billing: BrowserBilling } {
  const ownerId = ctx.ownerId ?? ctx.userId;
  const agentId = ctx.agentPageId ?? `global:${ctx.userId}`;
  // Keyed to the person whose turn this is as well: a browser signed in for one person (a website login) is never
  // driven by another person's turn in the same shared conversation.
  const sessionId = deriveBrowserSessionId({ tenantId: ctx.tenantId, ownerId, agentId, conversationId: ctx.conversationId, actingUserId: ctx.userId });
  // The agent's browser machine is keyed like its session minus the conversation: one agent's
  // conversations reuse its installed browser, never another principal's.
  const machineId = deriveBrowserMachineId({ tenantId: ctx.tenantId, ownerId, agentId });
  return {
    sessionId,
    machineId,
    agentId,
    billing: { driveId: ctx.driveId ?? null, ownerId, actorId: ctx.userId, agentPageId: ctx.agentPageId ?? null, conversationId: ctx.conversationId, automationRef: ctx.automationRef ?? null },
  };
}
