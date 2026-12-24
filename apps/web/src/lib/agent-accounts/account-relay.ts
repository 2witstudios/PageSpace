/**
 * The account relay's admission in the web process (ADR 0012 §Admission).
 *
 * Reads the facts `decideRelayAdmission` needs: whether the deployment has
 * the credential plane, this agent's tool allowlist, which substrate the call
 * targets, and who can run code in that sandbox (the session's owner and every
 * principal of its drive). On admission it hands the runner a `forward` that
 * is `sendAccountRequest`, the function behind the `http_request` tool, bound
 * to THIS turn's context. A script's request is therefore authorized for the
 * same human, session, agent page, conversation, run and MCP ceiling as the
 * agent's own `http_request` call, and never anything wider.
 */
import { decideRelayAdmission, type RelayAdmissionRefusal, type RelaySandboxFacts } from '@pagespace/lib/agent-accounts/script-relay/decide-relay-admission';
import type { RelayRequest } from '@pagespace/lib/agent-accounts/script-relay/decide-relay-request';
import type { HttpRequestToolResult } from '@pagespace/lib/agent-accounts/to-http-request-tool-result';
import type { BashAccountRelay, SandboxActorContext } from '@pagespace/lib/services/sandbox/tool-runners';
import type { ToolExecutionContext } from '@/lib/ai/core/types';

export type AccountRelayFacts = {
  readonly accountsConfigured: () => boolean;
  /** The session this conversation's own sandbox belongs to, if one exists yet. */
  readonly findSession: (conversationId: string) => Promise<{ readonly ownerId: string; readonly driveId: string | null } | null>;
  /** Every person who can run code in a drive's sandboxes (owner and members); null when it cannot be told (e.g. an org drive). */
  readonly drivePrincipals: (driveId: string) => Promise<readonly string[] | null>;
  readonly send: (context: ToolExecutionContext, request: RelayRequest) => Promise<HttpRequestToolResult>;
};

export type ResolveAccountRelay = (input: {
  readonly ctx: SandboxActorContext;
  readonly context: ToolExecutionContext;
  readonly accountIds: readonly string[];
}) => Promise<{ readonly ok: true; readonly relay: BashAccountRelay } | { readonly ok: false; readonly reason: RelayAdmissionRefusal }>;

/** Which substrate runs the call: the named environment's, else the session's own (a cloud sandbox when unbound). */
function targetSubstrate(ctx: SandboxActorContext): 'sprite' | 'local' {
  if (ctx.environment?.kind === 'environment') return ctx.environment.substrate ?? 'sprite';
  return ctx.sessionEnvironment?.substrate ?? 'sprite';
}

async function sandboxFacts(ctx: SandboxActorContext, facts: AccountRelayFacts): Promise<RelaySandboxFacts | null> {
  const membersOf = async (driveId: string | null) => (driveId === null ? null : facts.drivePrincipals(driveId));
  if (ctx.environment?.kind === 'environment') {
    // A persistent environment's sprite is shared by every session in it: its drive decides.
    const driveId = ctx.environment.driveId;
    if (driveId === null) return null;
    return { sessionOwnerUserId: ctx.userId, driveId, driveMemberUserIds: await membersOf(driveId) };
  }
  const session = await facts.findSession(ctx.conversationId);
  // No session yet: the first touch creates it for this actor, in this conversation's drive.
  const ownerId = session?.ownerId ?? ctx.userId;
  const driveId = session === null ? (ctx.driveId ?? null) : session.driveId;
  return { sessionOwnerUserId: ownerId, driveId, driveMemberUserIds: await membersOf(driveId) };
}

/**
 * A waiting request goes back to the script, which may print it, and into the chat, which may be
 * shared. The body, and the email read from it, is in neither yet, so it stays out.
 */
function withoutBody(result: HttpRequestToolResult): HttpRequestToolResult {
  if (!('approval' in result)) return result;
  const { subject } = result.approval;
  if (subject.body === undefined) return result;
  return { ...result, approval: { ...result.approval, subject: { ...subject, mail: undefined, body: { kind: 'from_script', type: subject.body.type } } } };
}

export function createAccountRelayResolver(facts: AccountRelayFacts): ResolveAccountRelay {
  return async ({ ctx, context, accountIds }) => {
    const substrateSupportsRelay = targetSubstrate(ctx) !== 'local';
    const admission = decideRelayAdmission({
      actorUserId: ctx.userId,
      declaredAccountIds: accountIds,
      accountsConfigured: facts.accountsConfigured(),
      enabledTools: context.enabledTools ?? null,
      substrateSupportsRelay,
      // Only read the sandbox's principals when everything cheaper already admits.
      sandbox: substrateSupportsRelay ? await sandboxFacts(ctx, facts) : null,
    });
    if (!admission.ok) return admission;
    return { ok: true, relay: { accountIds: admission.accountIds, forward: async (request) => withoutBody(await facts.send(context, request)) } };
  };
}
