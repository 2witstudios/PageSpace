import { NextResponse } from 'next/server';
import { getDrivePolicies } from '@pagespace/lib/organizations/policy-reader';
import { integrationDecision } from '@pagespace/lib/organizations/org-action-decisions';
import { orgPolicyRefusalResponse } from '@/lib/orgs/org-policy-refusal-response';
import { z } from 'zod';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { isOnPrem } from '@pagespace/lib/deployment-mode';
import { db } from '@pagespace/db/db';
import { loggers } from '@pagespace/lib/logging/logger-config'
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { getDriveAccess } from '@pagespace/lib/services/drive-service';
import { listDriveConnections, createConnection, findDriveConnection } from '@pagespace/lib/integrations/repositories/connection-repository'
import { getProviderById } from '@pagespace/lib/integrations/repositories/provider-repository'
import { resolveProviderConfig } from '@pagespace/lib/integrations/providers/builtin-providers';
import { encryptCredentials } from '@pagespace/lib/integrations/credentials/encrypt-credentials'
import { buildOAuthAuthorizationUrl } from '@pagespace/lib/integrations/oauth/oauth-handler'
import { createSignedState } from '@pagespace/lib/integrations/oauth/oauth-state';
import { validateIntegrationTargetUrl } from '@pagespace/lib/integrations/validation/validate-base-url';
import { actorFromAuth, deniedResponse } from '@/lib/auth/request-actor';

const AUTH_OPTIONS_READ = { allow: ['session'] as const };
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

const createConnectionSchema = z.object({
  providerId: z.string().min(1),
  name: z.string().min(1).max(100),
  credentials: z.record(z.string(), z.string()).optional(),
  baseUrlOverride: z.string().url().optional(),
  returnUrl: z.string().startsWith('/').optional(),
});

/**
 * GET /api/drives/[driveId]/integrations
 * List all integration connections for a drive.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ driveId: string }> }
) {
  if (isOnPrem()) return Response.json({ error: 'Not available' }, { status: 404 });
  const { driveId } = await context.params;
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
  if (isAuthError(auth)) return auth.error;

  try {
    // Verify drive membership
    const access = await getDriveAccess(driveId, actorFromAuth(auth));
    if (!access.isMember) {
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Access denied' }, { status: 403 }));
    }

    const connections = await listDriveConnections(db, driveId);

    const safeConnections = connections.map((c) => ({
      id: c.id,
      providerId: c.providerId,
      name: c.name,
      status: c.status,
      statusMessage: c.statusMessage,
      accountMetadata: c.accountMetadata,
      baseUrlOverride: c.baseUrlOverride,
      lastUsedAt: c.lastUsedAt,
      createdAt: c.createdAt,
      provider: c.provider ? {
        id: c.provider.id,
        slug: c.provider.slug,
        name: c.provider.name,
        description: c.provider.description,
      } : null,
    }));

    auditRequest(request, { eventType: 'data.read', userId: auth.userId, resourceType: 'drive_integration', resourceId: driveId, details: { action: 'list_connections', count: safeConnections.length } });

    return NextResponse.json({ connections: safeConnections });
  } catch (error) {
    loggers.api.error('Error listing drive integrations:', error as Error);
    return NextResponse.json({ error: 'Failed to list integrations' }, { status: 500 });
  }
}

/**
 * POST /api/drives/[driveId]/integrations
 * Create a new integration connection for a drive.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ driveId: string }> }
) {
  if (isOnPrem()) return Response.json({ error: 'Not available' }, { status: 404 });
  const { driveId } = await context.params;
  const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
  if (isAuthError(auth)) return auth.error;

  try {
    // Require OWNER or ADMIN role
    const access = await getDriveAccess(driveId, actorFromAuth(auth));
    if (!access.isOwner && !access.isAdmin) {
      return deniedResponse(actorFromAuth(auth), driveId, NextResponse.json({ error: 'Admin access required' }, { status: 403 }));
    }

    const body = await request.json();
    const validation = createConnectionSchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json(
        { error: 'Validation failed', details: validation.error.flatten().fieldErrors },
        { status: 400 }
      );
    }

    const { providerId, name, credentials, baseUrlOverride, returnUrl } = validation.data;

    // A stored override becomes the fetch base for credentialed tool calls:
    // refuse private / loopback / link-local / metadata targets before any write.
    if (baseUrlOverride) {
      const target = await validateIntegrationTargetUrl(baseUrlOverride);
      if (!target.ok) {
        return NextResponse.json(
          { error: 'Validation failed', details: { baseUrlOverride: [target.reason] } },
          { status: 400 }
        );
      }
    }

    const provider = await getProviderById(db, providerId);
    if (!provider || !provider.enabled) {
      return NextResponse.json({ error: 'Provider not found or disabled' }, { status: 404 });
    }

    if (provider.driveId && provider.driveId !== driveId) {
      return NextResponse.json({ error: 'Provider not available for this drive' }, { status: 404 });
    }

    // POL-11: an org that limits which services its drives may connect refuses the rest, before any OAuth
    // redirect or credential is taken. (The callback and every use of the connection ask again.)
    const serviceDecision = integrationDecision((await getDrivePolicies(driveId))?.policies ?? null, provider.slug);
    if (!serviceDecision.ok) return orgPolicyRefusalResponse(serviceDecision);

    const existing = await findDriveConnection(db, driveId, providerId);
    if (existing) {
      return NextResponse.json({ error: 'Connection already exists for this provider' }, { status: 409 });
    }

    // Builtin providers may have changed shape (new scopes, renamed auth
    // params) since this row was persisted — resolve to the canonical
    // in-memory definition rather than trusting the possibly-stale DB copy.
    const config = resolveProviderConfig(provider);
    if (!config) {
      return NextResponse.json({ error: 'Provider configuration is missing' }, { status: 500 });
    }

    // OAuth providers: redirect
    if (config.authMethod.type === 'oauth2') {
      if (!process.env.OAUTH_STATE_SECRET) {
        return NextResponse.json({ error: 'OAuth not configured' }, { status: 500 });
      }

      const baseUrl = process.env.WEB_APP_URL || process.env.NEXTAUTH_URL || 'http://localhost:3000';
      const redirectUri = `${baseUrl}/api/user/integrations/callback`;

      const state = createSignedState(
        {
          userId: auth.userId,
          // SEC-2/3: the callback re-checks drive admin as THIS credential, so its ceremony evidence rides the signed state.
          authentication: auth.authentication ?? null,
          providerId,
          name,
          driveId,
          returnUrl: returnUrl || `/d/${driveId}/settings/integrations`,
        },
        process.env.OAUTH_STATE_SECRET
      );

      const oauthConfig = config.authMethod.config;
      const envSlug = provider.slug.toUpperCase().replace(/[^A-Z0-9]/g, '_');
      const clientId = process.env[`INTEGRATION_${envSlug}_CLIENT_ID`] || '';

      if (!clientId) {
        loggers.api.error('Missing OAuth client ID for provider', { slug: provider.slug, envVar: `INTEGRATION_${envSlug}_CLIENT_ID` });
        return NextResponse.json({ error: 'OAuth not configured for this provider' }, { status: 500 });
      }

      const url = buildOAuthAuthorizationUrl(oauthConfig, {
        clientId,
        redirectUri,
        state,
      });

      auditRequest(request, { eventType: 'data.write', userId: auth.userId, resourceType: 'drive_integration', resourceId: driveId, details: { action: 'create_connection', providerId } });

      return NextResponse.json({ url });
    }

    // Non-OAuth providers
    if (!credentials || Object.keys(credentials).length === 0) {
      return NextResponse.json({ error: 'Credentials are required' }, { status: 400 });
    }

    const encrypted = await encryptCredentials(credentials);

    const connection = await createConnection(db, {
      providerId,
      driveId,
      name,
      status: 'active',
      credentials: encrypted,
      baseUrlOverride: baseUrlOverride ?? null,
      connectedBy: auth.userId,
      connectedAt: new Date(),
    });

    auditRequest(request, { eventType: 'data.write', userId: auth.userId, resourceType: 'drive_integration', resourceId: driveId, details: { action: 'create_connection', providerId } });

    return NextResponse.json({
      connection: {
        id: connection.id,
        providerId: connection.providerId,
        name: connection.name,
        status: connection.status,
        createdAt: connection.createdAt,
      },
    }, { status: 201 });
  } catch (error) {
    loggers.api.error('Error creating drive integration:', error as Error);
    return NextResponse.json({ error: 'Failed to create integration' }, { status: 500 });
  }
}
