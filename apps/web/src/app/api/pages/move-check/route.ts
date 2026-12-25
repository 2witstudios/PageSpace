import { NextResponse } from 'next/server';
import { z } from 'zod/v4';
import { db } from '@pagespace/db/db';
import { eq } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { agentsCanBeAddedTo } from '@pagespace/lib/agents/agent-drive-reach';
import { countWorkflowsLeftBy } from '@pagespace/lib/agents/agent-workflows';
import { isDriveLead } from '@pagespace/lib/permissions/drive-relationship';
import { othersLoseAccessInHome, pagesThatWouldMove } from '@pagespace/lib/permissions/others-access';
import { isHomeDrive } from '@pagespace/lib/services/drive-guards';
import { PageType } from '@pagespace/lib/utils/enums';
import { authenticateRequestWithOptions, getPrincipalTreePermissions, isAuthError } from '@/lib/auth';
import type { MovedAgents } from '@/lib/pages/moved-agents-note';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

const AUTH_OPTIONS = { allow: ['session'] as const, requireCSRF: true };

const requestSchema = z.object({
  pageIds: z.array(z.string().min(1)).min(1).max(1000),
  targetDriveId: z.string().min(1),
});

/**
 * What a move of these pages, with everything under them, into this drive changes, for the move dialog to say so first:
 * whether other people lose access (only a move into the caller's own Home takes it away), how many agents move, and how many
 * workflows that switches off. For
 * someone who may edit every one of them, those below included, as the move asks.
 */
export async function POST(request: Request) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;

  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  const { pageIds, targetDriveId } = parsed.data;

  try {
    const target = await db.query.drives.findFirst({ where: eq(drives.id, targetDriveId), columns: { kind: true, ownerId: true } });
    const moving = await pagesThatWouldMove(pageIds, targetDriveId);
    const asked = [...new Set([...pageIds, ...moving.map(({ id }) => id)])];
    const permissions = await getPrincipalTreePermissions(auth, asked);
    if (asked.some((id) => !permissions.get(id)?.canEdit)) {
      // The same answer whichever page it is: one below may be one the caller does not know of.
      return deniedResponse(actorFromAuth(auth), pageIds[0], NextResponse.json({ error: 'You need edit permission to move these pages' }, { status: 403 }));
    }
    const agents = moving.filter(({ type }) => type === PageType.AI_CHAT);
    const movedAgents: MovedAgents = {
      count: agents.length,
      canReturn: await agentsCanBeAddedTo(agents.map(({ driveId }) => driveId)),
      workflows: await countWorkflowsLeftBy(agents, asked, targetDriveId),
    };
    const othersLoseAccess = target !== undefined && isHomeDrive(target) && isDriveLead(auth.userId, target)
      && await othersLoseAccessInHome(moving, target.ownerId);
    return NextResponse.json({ othersLoseAccess, movedAgents });
  } catch (error) {
    loggers.api.error('Error checking what a move changes:', error as Error);
    return NextResponse.json({ error: 'Failed to check the move' }, { status: 500 });
  }
}
