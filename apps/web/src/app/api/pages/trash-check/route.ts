import { NextResponse } from 'next/server';
import { z } from 'zod/v4';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { authenticateRequestWithOptions, canPrincipalDeletePage, checkMCPPageScope, isAuthError } from '@/lib/auth';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';
import { publishedBeforeTrash } from '@/lib/canvas/find-still-published';

const AUTH_OPTIONS = { allow: ['session', 'mcp'] as const, requireCSRF: true };

const requestSchema = z.object({ pageIds: z.array(z.string().min(1)).min(1).max(1000) });

/**
 * What moving pages to the trash would take off the public site, for the confirm dialog to say so first:
 * `pages` when one of them is published, `below` when a page under them is. For someone who may trash them all.
 */
export async function POST(request: Request) {
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;

  const parsed = requestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });

  try {
    for (const pageId of parsed.data.pageIds) {
      const scopeError = await checkMCPPageScope(auth, pageId);
      if (scopeError) return scopeError;
      if (!(await canPrincipalDeletePage(auth, pageId))) {
        return deniedResponse(actorFromAuth(auth), pageId, NextResponse.json({ error: 'You need delete permission to remove these pages' }, { status: 403 }));
      }
    }
    return NextResponse.json(await publishedBeforeTrash(parsed.data.pageIds));
  } catch (error) {
    loggers.api.error('Error checking published pages:', error as Error);
    return NextResponse.json({ error: 'Failed to check published pages' }, { status: 500 });
  }
}
