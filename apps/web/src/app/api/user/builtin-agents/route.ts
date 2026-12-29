import { NextResponse } from 'next/server';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { readBuiltinAgents } from '@/lib/agents/builtin-agent-pointers';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { ensureHomeEnvOfUser } from '@pagespace/lib/services/drive-envs/home-env';
import { getHomeDrive } from '@pagespace/lib/services/drive-service';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { auditRequest } from '@pagespace/lib/audit/audit-log';

export type { BuiltinAgentPointer } from '@/lib/agents/builtin-agent-pointers';

const AUTH_OPTIONS = { allow: ['session'] as const };

/**
 * Give Imago to an account that never got its agent, and a Home drive first when
 * it has none: a session kept alive by a device refresh, which unlike sign-in
 * provisions nothing. Without it Imago has no chat to open. A trashed agent page
 * is left for sign-in to replace, so it can still be restored. Null on failure:
 * the pointers are answered either way.
 */
async function provisionMissingImago(userId: string): Promise<string | null> {
  try {
    if (!(await getHomeDrive(userId))) await provisionHomeDriveIfNeeded(userId);
    return (await provisionImagoAgents(userId)).agents.imago;
  } catch (error) {
    loggers.api.error('Error provisioning the missing Imago agent:', error as Error, { userId });
    return null;
  }
}

/**
 * The session viewer's built-in agent pointers, one per registry key, in
 * registry order. The user is the authenticated session's — nothing in the
 * request can name another.
 */
export async function GET(req: Request) {
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;
  const userId = auth.userId;

  auditRequest(req, { eventType: 'data.read', userId, resourceType: 'builtin_agents', resourceId: 'self' });

  try {
    const { agents, recorded } = await readBuiltinAgents(userId);

    if (!recorded) {
      const pageId = await provisionMissingImago(userId);
      const imago = agents.find((agent) => agent.key === 'imago');
      if (pageId !== null && imago) imago.pageId = pageId;
    }
    // Imago asks this when it opens, so a session that outlived the last sign-in gets its Home environment here.
    await ensureHomeEnvOfUser(userId);

    return NextResponse.json({ agents });
  } catch (error) {
    loggers.api.error('Error fetching built-in agents:', error as Error);
    return NextResponse.json({ error: 'Failed to fetch built-in agents' }, { status: 500 });
  }
}
