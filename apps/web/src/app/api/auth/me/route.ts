import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { authRepository } from '@/lib/repositories/auth-repository';
import { isExternalHttpUrl } from '@/lib/auth/google-avatar';
import { toPersonalSubscriptionTier } from '@pagespace/lib/billing/subscription-tiers';
import { getAgentIdentitySummary } from '@pagespace/lib/services/agent-identities';
import { canSendEmail } from '@pagespace/lib/services/email-service';

// Session (browser) and OAuth (CLI `pagespace login` identity confirmation,
// ADR 0003) both resolve identity the same way; `mcp_*` tokens are scoped
// agent credentials with no single "current user" concept and stay excluded
// — a scoped token is its own drive-member principal (ADR 0002 Decision 2),
// and `auth.userId` here would still resolve to the personal owner behind
// it, handing that owner's email/name/image to whatever holds the token.
// `pagespace keys create`'s post-mint `confirmIdentity` call (loopback-flow.ts)
// also authenticates with the freshly-minted mcp_* token and so no longer
// resolves — that call's result isn't even read by `keys create` (only
// `login`/`login-device`/`whoami` render `identity`), and its failure is
// already caught and silently absorbed (loopback-flow.ts), so this is a
// no-op UX-wise, not a functional regression.
const AUTH_OPTIONS = { allow: ['session', 'oauth'] as const, requireCSRF: false };

export async function GET(req: Request) {
  const auth = await authenticateRequestWithOptions(req, AUTH_OPTIONS);
  if (isAuthError(auth)) return auth.error;

  const user = await authRepository.findUserById(auth.userId);

  if (!user) {
    console.error(`[AUTH] User not found for userId: ${auth.userId}`);
    return Response.json({ error: 'User not found' }, { status: 404 });
  }

  // Only log in debug mode to reduce auth spam
  if (process.env.NODE_ENV === 'development' && process.env.DEBUG_AUTH === 'true') {
    console.log(`[AUTH] User profile loaded: ${user.email} (provider: ${user.provider}, id: ${user.id})`);
  }

  auditRequest(req, { eventType: 'data.read', userId: auth.userId, resourceType: 'user_profile', resourceId: auth.userId });

  const safeImage = isExternalHttpUrl(user.image) ? null : user.image;

  const profile = {
    id: user.id,
    name: user.name,
    email: user.email,
    image: safeImage,
    role: user.role,
    emailVerified: user.emailVerified,
    // Coerced to the canonical vocabulary here (not left as the raw, untyped
    // DB column) so every client consumer gets a value `isSandboxAvailable`
    // and friends can trust directly, same as every server-side tier read.
    subscriptionTier: toPersonalSubscriptionTier(user.subscriptionTier),
    // ADR 0008 Decision 1 — additive: every existing field above is unchanged,
    // and the CLI's `confirm-identity` parser ignores keys it does not declare.
    accountType: user.accountType,
    // Without it, a client would ask people to verify an email this deployment can never send.
    canSendVerificationEmail: canSendEmail(),
  };

  if (user.accountType !== 'agent') {
    return Response.json(profile);
  }

  const identity = await getAgentIdentitySummary(user.id);
  return Response.json({
    ...profile,
    agent: {
      ownerUserId: identity?.ownerUserId ?? null,
      claimedAt: identity?.claimedAt ?? null,
      source: identity?.source ?? null,
    },
  });
}
