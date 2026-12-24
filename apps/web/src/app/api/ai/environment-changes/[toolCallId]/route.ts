/**
 * The person's answer to an environment change their assistant proposed —
 * `/api/ai/environment-changes/[toolCallId]`.
 *
 * GET  ?conversationId=                          → { view } | { outcome }
 * POST { decision, conversationId, shown? }      → { outcome }
 *
 * SIGNED-IN SESSIONS ONLY, with CSRF on the click: no token, and so nothing an
 * assistant can call, may answer. Everything else is decided in
 * `lib/drive-envs/environment-changes.ts`.
 */
import { NextResponse } from 'next/server';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { environmentChangeClickSchema } from '@pagespace/lib/drive-envs/environment-change-wire';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { actorFromAuth } from '@/lib/auth/request-actor';
import { answerEnvironmentChange, readEnvironmentChange } from '@/lib/drive-envs/environment-changes';

const AUTH_OPTIONS_READ = { allow: ['session'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

type Params = { params: Promise<{ toolCallId: string }> };

function notFound(request: Request, userId: string, toolCallId: string): NextResponse {
  auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'environment_change', resourceId: toolCallId, details: { route: 'ai/environment-changes', reason: 'not_found' } });
  return NextResponse.json({ error: 'This request is no longer waiting for an answer.' }, { status: 404 });
}

export async function GET(request: Request, context: Params) {
  try {
    const { toolCallId } = await context.params;
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) return auth.error;
    const conversationId = new URL(request.url).searchParams.get('conversationId');
    if (!conversationId) return NextResponse.json({ error: 'conversationId is required' }, { status: 400 });

    const result = await readEnvironmentChange({ actor: actorFromAuth(auth), conversationId, toolCallId });
    if (result.status === 'not_found') return notFound(request, auth.userId, toolCallId);
    auditRequest(request, { eventType: 'data.read', userId: auth.userId, resourceType: 'environment_change', resourceId: toolCallId, details: { route: 'ai/environment-changes', conversationId } });
    return NextResponse.json(result.status === 'open' ? { view: result.view } : { outcome: result.outcome });
  } catch (error) {
    loggers.api.error('Failed to read an environment change', error instanceof Error ? error : new Error(String(error)));
    return NextResponse.json({ error: 'The request could not be loaded.' }, { status: 500 });
  }
}

export async function POST(request: Request, context: Params) {
  try {
    const { toolCallId } = await context.params;
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;
    const parsed = environmentChangeClickSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: 'Invalid answer' }, { status: 400 });

    const { conversationId, decision } = parsed.data;
    const result = await answerEnvironmentChange({ actor: actorFromAuth(auth), conversationId, toolCallId }, parsed.data);
    if (result.status === 'not_found') return notFound(request, auth.userId, toolCallId);
    if (result.status === 'changed') return NextResponse.json({ error: 'This request changed. Check it again before you allow it.', reason: 'changed' }, { status: 409 });
    if (result.status === 'busy') return NextResponse.json({ error: 'Your answer is still being handled. Try again in a moment.', reason: 'busy' }, { status: 409 });

    const { outcome, tool, view } = result;
    const recorded = result.status === 'answered';
    if (!recorded || !result.replayed) {
      auditRequest(request, {
        eventType: outcome.outcome === 'refused' ? 'authz.access.denied' : 'data.write',
        userId: auth.userId,
        resourceType: 'drive',
        resourceId: view?.driveId ?? toolCallId,
        details: {
          route: 'ai/environment-changes', tool, toolCallId, conversationId, decision, outcome: outcome.outcome, name: view?.name,
          ...(!recorded && { recorded }),
          ...(outcome.outcome === 'refused' && { reason: outcome.reason }),
          ...(outcome.outcome === 'allowed' && { envId: outcome.environment.id }),
        },
      });
    }
    if (result.status === 'unrecorded') {
      loggers.api.error('An environment change was answered but its outcome was not stored', result.error instanceof Error ? result.error : new Error(String(result.error)));
      const error = outcome.outcome === 'allowed'
        ? `This was done for "${outcome.environment.label}", but your assistant could not be told. You do not need to allow it again.`
        : 'Your answer could not be saved. Nothing was changed. Try again.';
      return NextResponse.json({ error }, { status: 500 });
    }
    return NextResponse.json({ outcome });
  } catch (error) {
    loggers.api.error('Failed to answer an environment change', error instanceof Error ? error : new Error(String(error)));
    return NextResponse.json({ error: 'Your answer could not be handled. Check your environments before you try again.' }, { status: 500 });
  }
}
