/**
 * An agent's dreams (SLP-3.4): what agent settings shows, and "Dream now".
 *
 * GET  — the dreaming switch, the last dreams (time, status, journal link)
 *        and today's "Dream now" allowance. Anyone who can edit the agent.
 * POST — Dream now: starts one dream immediately. It answers 202 with the dream id as soon as the dream holds the
 *        agent (before the model call), and the dream finishes after the response (`after`); the settings panel
 *        polls GET while it runs. A refusal before that point (not the owner, already dreaming) answers at once.
 *        Only the dream's owner (the owner of the agent's drive) may start
 *        one, since it reads their conversations and spends their credits;
 *        credit-gated (the dream reserves before its model call) and limited
 *        to three in any 24 hours.
 */

import { NextResponse, after } from 'next/server';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { users } from '@pagespace/db/schema/auth';
import { drives, pages } from '@pagespace/db/schema/core';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { isDriveLead } from '@pagespace/lib/permissions/drive-relationship';
import { isMemoryAvailable } from '@pagespace/lib/billing/automation-preferences';
import { resolvePersonalCapabilityTier } from '@pagespace/lib/billing/deployment-capability';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { errorLogFields } from '@pagespace/lib/logging/error-cause';
import { authenticateRequestWithOptions, isAuthError, canPrincipalEditPage } from '@/lib/auth';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { runDream } from '@/lib/dreams/dream-service';
import { DREAM_NOW_DAILY_LIMIT, manualDreamsInLastDay, recentDreams } from '@/lib/dreams/dream-status';

const AUTH_READ = { allow: ['session'] as const, requireCSRF: false };
const AUTH_WRITE = { allow: ['session'] as const, requireCSRF: true };

async function loadAgent(pageId: string) {
  const [row] = await db
    .select({
      id: pages.id,
      type: pages.type,
      isTrashed: pages.isTrashed,
      driveId: pages.driveId,
      dreamEnabled: pages.dreamEnabled,
      ownerId: drives.ownerId,
      ownerName: users.name,
      ownerTier: users.subscriptionTier,
    })
    .from(pages)
    .innerJoin(drives, eq(drives.id, pages.driveId))
    .innerJoin(users, eq(users.id, drives.ownerId))
    .where(eq(pages.id, pageId))
    .limit(1);
  return row && row.type === 'AI_CHAT' && !row.isTrashed ? row : null;
}

export async function GET(request: Request, context: { params: Promise<{ pageId: string }> }) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_READ);
    if (isAuthError(auth)) return auth.error;
    const actor = actorFromAuth(auth);
    const { pageId } = await context.params;

    if (!(await canPrincipalEditPage(auth, pageId))) {
      return deniedResponse(actor, pageId, NextResponse.json({ error: 'You do not have permission to view this agent\'s dreams' }, { status: 403 }));
    }
    const agent = await loadAgent(pageId);
    if (!agent) return NextResponse.json({ error: 'Agent not found' }, { status: 404 });

    const now = new Date();
    const [dreams, usedToday] = await Promise.all([recentDreams(pageId, actor), manualDreamsInLastDay(pageId, now)]);

    auditRequest(request, { eventType: 'data.read', userId: auth.userId, resourceType: 'agent_dreams', resourceId: pageId, details: { action: 'get_agent_dreams' } });

    return NextResponse.json({
      dreamEnabled: agent.dreamEnabled,
      isOwner: isDriveLead(auth.userId, agent),
      ownerName: agent.ownerName,
      entitled: isMemoryAvailable(resolvePersonalCapabilityTier(agent.ownerTier)),
      driveId: agent.driveId,
      dreamNow: { limit: DREAM_NOW_DAILY_LIMIT, used: usedToday, remaining: Math.max(0, DREAM_NOW_DAILY_LIMIT - usedToday) },
      lastDream: dreams[0] ?? null,
      recent: dreams,
    });
  } catch (error) {
    loggers.api.error('Error fetching agent dreams', errorLogFields(error));
    return NextResponse.json({ error: 'Failed to load dreams' }, { status: 500 });
  }
}

export async function POST(request: Request, context: { params: Promise<{ pageId: string }> }) {
  try {
    const auth = await authenticateRequestWithOptions(request, AUTH_WRITE);
    if (isAuthError(auth)) return auth.error;
    const actor = actorFromAuth(auth);
    const { pageId } = await context.params;

    if (!(await canPrincipalEditPage(auth, pageId))) {
      return deniedResponse(actor, pageId, NextResponse.json({ error: 'You do not have permission to dream this agent' }, { status: 403 }));
    }
    const agent = await loadAgent(pageId);
    if (!agent) return NextResponse.json({ error: 'Agent not found' }, { status: 404 });
    if (!isDriveLead(auth.userId, agent)) {
      return NextResponse.json(
        { error: 'Only the owner of this agent\'s drive can start a dream: it reads their conversations and uses their credits.', code: 'not_owner' },
        { status: 403 },
      );
    }
    if (!isMemoryAvailable(resolvePersonalCapabilityTier(agent.ownerTier))) {
      return NextResponse.json({ error: 'Dreams need a plan that includes Memory.', code: 'not_entitled' }, { status: 402 });
    }

    const used = await manualDreamsInLastDay(pageId, new Date());
    if (used >= DREAM_NOW_DAILY_LIMIT) {
      return NextResponse.json(
        { error: `You can start up to ${DREAM_NOW_DAILY_LIMIT} dreams in any 24 hours for each agent. One frees up 24 hours after the earliest.`, code: 'limit' },
        { status: 429 },
      );
    }

    let markClaimed: (dreamId: string) => void = () => undefined;
    const claimed = new Promise<string>((resolve) => { markClaimed = resolve; });
    const run = runDream({ agentPageId: pageId, ownerId: auth.userId, trigger: 'manual', onClaimed: markClaimed });
    const first = await Promise.race([
      run.then((outcome) => ({ kind: 'finished' as const, outcome })),
      claimed.then((dreamId) => ({ kind: 'started' as const, dreamId })),
    ]);

    if (first.kind === 'started') {
      after(async () => {
        const outcome = await run;
        auditRequest(request, {
          eventType: 'data.write',
          userId: auth.userId,
          resourceType: 'agent_dreams',
          resourceId: pageId,
          details: { action: 'dream_now', status: outcome.status, dreamId: outcome.dreamId },
        });
      });
      return NextResponse.json({ dreamId: first.dreamId, status: 'running' }, { status: 202 });
    }

    const { outcome } = first;
    auditRequest(request, {
      eventType: 'data.write',
      userId: auth.userId,
      resourceType: 'agent_dreams',
      resourceId: pageId,
      details: { action: 'dream_now', status: outcome.status, dreamId: outcome.dreamId },
    });
    if (outcome.status === 'succeeded') return NextResponse.json({ outcome });
    if (outcome.status === 'failed') return NextResponse.json({ outcome, error: outcome.message }, { status: 500 });
    const status = outcome.code === 'credits' ? 402 : outcome.code === 'already_dreaming' ? 409 : outcome.code === 'not_owner' ? 403 : 200;
    return NextResponse.json({ outcome, ...(status !== 200 && { error: outcome.message }) }, { status });
  } catch (error) {
    loggers.api.error('Error starting a dream', errorLogFields(error));
    return NextResponse.json({ error: 'Failed to start the dream' }, { status: 500 });
  }
}
