import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { actorFromAuth } from '@/lib/auth/request-actor';
import { getAccountAuthority } from '@/lib/agent-accounts/account-authority-client';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';

export async function GET(request: Request, { params }: { params: Promise<{ agentId: string }> }) {
  const auth = await authenticateRequestWithOptions(request, { allow: ['session'] });
  if (isAuthError(auth)) return auth.error;
  const { agentId } = await params;

  try {
    const authority = getAccountAuthority();
    if (authority === null) return Response.json({ configured: false, accounts: [] });

    const accounts = await authority.listAccounts({ actor: actorFromAuth(auth), owner: { kind: 'imago', agentPageId: agentId } });
    if (accounts === null) return Response.json({ error: 'Access denied' }, { status: 403 });

    auditRequest(request, { eventType: 'data.read', userId: auth.userId, resourceType: 'agent_accounts', resourceId: agentId });
    return Response.json({
      configured: true,
      accounts: accounts.map(({ id, name, ownerKind, allowedOrigins }) => ({
        id, name, ownerKind, allowedOrigins,
      })),
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    loggers.api.error('Error listing Imago accounts', error as Error);
    return Response.json({ error: 'Failed to list accounts' }, { status: 500 });
  }
}
