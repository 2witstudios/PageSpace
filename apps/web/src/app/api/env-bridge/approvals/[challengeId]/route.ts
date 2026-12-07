/**
 * The owner's click on a pending local-environment approval — `/api/env-bridge/approvals/[challengeId]`
 * (GA wave 2, leaves 5–6; Tier B).
 *
 * GET   → { challengeId, envId, principal, expiresAt, request }   — the ENV OWNER only
 * POST  { decision: 'allow' | 'deny', scope? } → { outcome, … }   — the ENV OWNER only
 * DELETE → revoke the durable approval this id names            — the ENV OWNER only, NO drive check (Codex P1 #5, review round 1)
 *
 * A machine that reached the `ask` verdict froze the exact normalised request
 * under a challenge id and answered `ask_pending:<id>`; the bridge client
 * remembered what re-issuing it needs (`pending-approvals.ts`). This route
 * lets the environment's OWNER — and nobody else — see that frozen request
 * (the card renders it verbatim, as the machine signed it) and answer it.
 *
 * **Owner only, by the row ([D-6]).** The clicker must be
 * `drive_env_local.ownerId`. A drive admin who did not enrol the machine is
 * 403 (`not_owner`), audited. No drive role is consulted: approving a command
 * on someone else's laptop is not drive administration.
 *
 * **Allow re-issues, it does not run.** On Allow the server sends the machine
 * the SAME unsigned frame it sent before, under the same principal, as a fresh
 * grant carrying a server-signed `approvalIntent { challengeId, scope,
 * expiresAt }`. The MACHINE looks the frozen request up by that id,
 * byte-compares the re-issued request against it — argument by argument, and
 * by the grant's `argsHash` for a write's bytes — and runs only on a match
 * (`approval_mismatch` when the re-normalised request drifted, which leaves
 * the question answerable; `approval_unknown` for a challenge the machine
 * never froze or no longer holds, another principal or other args). This route can only ask the machine to
 * honour a question the machine itself framed; it cannot introduce a request.
 *
 * **One click, no passkey (LEN-1, ADR 0010).** Being signed in to the same
 * account, as the machine's owner, with the CSRF token, is what stands behind
 * the click. Until 2026-12 it also carried a WebAuthn assertion the machine
 * verified itself; the founder ruled re-authentication out of the flow of
 * work. What still protects the owner is unchanged and lives on the machine:
 * the challenge lookup, the byte-compare, the expiry and the scope.
 *
 * **The `chat` scope (LEN-3).** Besides once / session / 30d / until revoked,
 * the owner may remember an answer for THIS one conversation: the machine
 * holds it in its process, bound to the conversation that asked, and it is
 * gone when the daemon stops.
 *
 * **After the challenge TTL ⇒ `approval_expired`** (410): the frozen request
 * dies with the grant that framed it, on the machine and here.
 *
 * Every answer is audited on the env with the challenge id.
 */
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { actorFromAuth } from '@/lib/auth/request-actor';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { isLocalEnvsEnabled } from '@pagespace/lib/services/drive-envs/local-envs-enabled';
import type { MachineResultFrame } from '@pagespace/lib/env-bridge/machine-signatures';
import { APPROVAL_UNPROVEN_MESSAGE, ENV_APPROVAL_SCOPES, ENV_APPROVAL_READ_MAX_BASE64_CHARS, ENV_APPROVAL_STDERR_MAX_CHARS, ENV_APPROVAL_STDOUT_MAX_CHARS, type EnvApprovalClickResponse, type RequestEnvApprovalOutput } from '@/lib/ai/tools/env-approval-tools';
import { EnvBridgeError, getEnvBridgeClient } from '@/lib/env-bridge/bridge-client';
import { getPendingApprovalStore, type PendingEnvApproval } from '@/lib/env-bridge/pending-approvals';
import { getApprovalMirrorStore, getDriveEnvStore, markEnvApprovalAcknowledged, markEnvApprovalRevoked, rememberEnvApproval } from '@/lib/drive-envs/drive-envs-runtime';
import { revokeLocalEnvApproval } from '@/lib/env-bridge/revoke';
import { approvalExpiry } from '@pagespace/lib/env-bridge/decide-approval';
import { approvalQuestionStands, peekPtyChannelRegistry } from '@/lib/env-bridge/pty-channels';
import { replayToInstance, resolveHolderRoute } from '@/lib/env-bridge/instance-routing';

const AUTH_OPTIONS_READ = { allow: ['session'] as const, requireCSRF: false };
const AUTH_OPTIONS_WRITE = { allow: ['session'] as const, requireCSRF: true };

/** The decision and, for Allow, how long to remember it. No proof of the owner rides a click (LEN-1). */
const bodySchema = z
  .object({
    decision: z.enum(['allow', 'deny']),
    scope: z.enum(ENV_APPROVAL_SCOPES).optional(),
    /**
     * TOLERATED, NEVER READ. A client that predates one-click approvals still asks for the
     * passkey and sends its assertion (the Imago bundle a deployment can lag behind, a tab
     * opened before the update). Refusing it would break that client's Allow and un-send
     * nothing; accepting it cannot widen anything, because only `decision` and `scope` are read.
     */
    assertion: z.unknown().optional(),
  })
  .strict();

type Params = { params: Promise<{ challengeId: string }> };

/** Bridge failures where the grant never reached the computer: nothing can have run there. */
const GRANT_NEVER_SENT: ReadonlySet<string> = new Set(['not_connected', 'send_failed']);

/**
 * The pending question lives in the memory of the web instance that holds the
 * machine's socket — the only one that could re-issue it anyway. A click that
 * lands elsewhere and names its env (`?envId=`) is replayed to that instance
 * (M2; it was simply "expired" before). A routing hint only: the instance
 * that serves it authenticates and authorizes the click from scratch.
 */
async function replayIfHeldElsewhere(request: Request, challengeId: string): Promise<Response | null> {
  if (getPendingApprovalStore().get(challengeId, Date.now()) !== undefined) return null;
  const envId = new URL(request.url).searchParams.get('envId');
  if (envId === null || envId.length === 0) return null;
  const route = await resolveHolderRoute(envId, request);
  return route.kind === 'replay' ? replayToInstance(route.instanceId) : null;
}

/** The pending entry and the sibling it belongs to, or the response that ends the request. */
async function loadForOwner(request: Request, challengeId: string, userId: string, now: number): Promise<{ ok: true; pending: PendingEnvApproval; ownerId: string; sibling: Awaited<ReturnType<Awaited<ReturnType<typeof getDriveEnvStore>>['findLocalByEnvId']>> } | { ok: false; response: Response }> {
  const pending = getPendingApprovalStore().get(challengeId, now);
  if (!pending) {
    auditRequest(request, { eventType: 'authz.access.denied', userId, resourceType: 'drive_env_approval', resourceId: challengeId, details: { route: 'env-bridge/approvals', reason: 'unknown_or_expired' } });
    return { ok: false, response: NextResponse.json({ error: 'No pending approval with this id — it was answered, or the request it froze has expired', outcome: 'expired', reason: 'approval_expired' }, { status: 410 }) };
  }
  const sibling = await (await getDriveEnvStore()).findLocalByEnvId(pending.envId);
  if (!sibling || sibling.revokedAt !== null) {
    getPendingApprovalStore().take(challengeId, now);
    return { ok: false, response: NextResponse.json({ error: 'Environment not found', outcome: 'unknown' }, { status: 404 }) };
  }
  // The env OWNER only (D-6): the human who enrolled the machine, never a drive role.
  if (sibling.ownerId !== userId) {
    auditRequest(request, {
      eventType: 'authz.access.denied',
      userId,
      resourceType: 'drive_env',
      resourceId: pending.envId,
      details: { route: 'env-bridge/approvals', operation: 'approve', challengeId, ownerId: sibling.ownerId },
      riskScore: 0.5,
    });
    return {
      ok: false,
      response: NextResponse.json(
        { error: `Only this machine's owner (the user who enrolled it, ${sibling.ownerId}) can approve what runs on it — drive admins can delete or revoke it, but not drive it`, outcome: 'not_owner', reason: 'not_owner', ownerId: sibling.ownerId },
        { status: 403 },
      ),
    };
  }
  return { ok: true, pending, ownerId: sibling.ownerId, sibling };
}

export async function GET(request: Request, context: Params) {
  if (!isLocalEnvsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  try {
    const { challengeId } = await context.params;
    const elsewhere = await replayIfHeldElsewhere(request, challengeId);
    if (elsewhere) return elsewhere;
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_READ);
    if (isAuthError(auth)) return auth.error;
    const loaded = await loadForOwner(request, challengeId, auth.userId, Date.now());
    if (!loaded.ok) return loaded.response;
    const { pending, sibling } = loaded;
    auditRequest(request, { eventType: 'data.read', userId: auth.userId, resourceType: 'drive_env', resourceId: pending.envId, details: { route: 'env-bridge/approvals', operation: 'read', challengeId } });
    return NextResponse.json({
      challengeId,
      envId: pending.envId,
      principal: pending.principal,
      expiresAt: pending.expiresAt,
      // Verbatim: the frozen request as the MACHINE signed it.
      request: pending.pending.request,
      // For a write, the machine's own per-file findings — path, mode, byte
      // count and why it was escalated, in the classifier's closed vocabulary
      // (hardening A7). Passed through untouched: the card must never render a
      // word the server or the model composed.
      ...(pending.pending.files !== undefined && { files: pending.pending.files }),
      scopes: ENV_APPROVAL_SCOPES,
      // What an approval would cover, in the MACHINE's own closed vocabulary
      // (LEN-3, LEN-4): `program` (the named programs), `command` (one exact
      // command line), `folder`, `file`, or `never` (a terminal, or a command
      // on the always-ask list). `alwaysAsk` is the machine's reason for
      // asking at Full access (LEN-9). Passed through untouched: the card
      // never renders a word the server or the model composed.
      coverage: pending.pending.coverage,
      ...(pending.pending.alwaysAsk !== undefined && { alwaysAsk: pending.pending.alwaysAsk }),
      // The computer's level and the one the machine said it applies (LEN-7,
      // LEN-8), so the card can say why it is asking. `null` until known.
      accessLevel: sibling?.accessLevel ?? null,
      effectiveAccessLevel: sibling?.effectiveAccessLevel ?? null,
    });
  } catch (error) {
    loggers.api.error('Failed to read a pending environment approval', error instanceof Error ? error : new Error(String(error)));
    return NextResponse.json({ error: 'Failed to read the pending approval' }, { status: 500 });
  }
}

/** Cut a stream to the tool output bound (UTF-16 length, the unit zod measures); says whether it cut. */
function bounded(text: string, maxChars: number): { text: string; cut: boolean } {
  return text.length > maxChars ? { text: text.slice(0, maxChars), cut: true } : { text, cut: false };
}

/** The tool result for a machine reply to the re-issued grant. Output is truncated to the schema's bounds so the result always merges. */
function outcomeOf(challengeId: string, scope: RequestEnvApprovalOutput['scope'], reply: MachineResultFrame): RequestEnvApprovalOutput {
  switch (reply.type) {
    case 'exec_result': {
      const stdout = bounded(Buffer.from(reply.stdoutB64, 'base64').toString('utf8'), ENV_APPROVAL_STDOUT_MAX_CHARS);
      const stderr = bounded(Buffer.from(reply.stderrB64, 'base64').toString('utf8'), ENV_APPROVAL_STDERR_MAX_CHARS);
      return {
        challengeId,
        outcome: 'allowed',
        scope,
        exitCode: reply.exitCode,
        stdout: stdout.text,
        stderr: stderr.text,
        truncated: reply.truncated || stdout.cut || stderr.cut,
      };
    }
    case 'fs_write_result':
      return reply.ok ? { challengeId, outcome: 'allowed', scope } : { challengeId, outcome: 'failed', scope, error: reply.error ?? 'write failed' };
    case 'fs_read_result': {
      if (!reply.found) return { challengeId, outcome: 'allowed', scope, read: { found: false } };
      if (reply.contentB64 === undefined) return { challengeId, outcome: 'failed', scope, error: 'missing_read_content' };
      const { text, cut } = bounded(reply.contentB64, ENV_APPROVAL_READ_MAX_BASE64_CHARS);
      return { challengeId, outcome: 'allowed', scope, read: { found: true, contentB64: text, truncated: cut } };
    }
    case 'pty_opened':
      // A terminal (M2): it is open now, on the stream that asked for it.
      return { challengeId, outcome: 'allowed', scope };
    case 'approval_revoke_result':
    case 'pause_result':
    case 'access_level_result':
      // Not an answer to a grant; a click can never be answered by an ack.
      return { challengeId, outcome: 'failed', error: 'unexpected_frame' };
    case 'grant_denied':
      // `approval_unknown`: the click can never match on that machine (no such question there any more,
      // another principal, other args) — a mismatch the server does NOT restore (LEN-17).
      if (reply.reason === 'approval_mismatch' || reply.reason === 'approval_unknown') return { challengeId, outcome: 'mismatch', error: reply.reason };
      if (reply.reason === 'approval_expired') return { challengeId, outcome: 'expired', error: reply.reason };
      // A daemon that predates one-click approvals: say what to do, not just the machine's word for it.
      if (reply.reason === 'approval_unproven') return { challengeId, outcome: 'failed', scope, error: APPROVAL_UNPROVEN_MESSAGE };
      return { challengeId, outcome: 'failed', error: reply.reason };
  }
}

/**
 * Whether the MACHINE says it stored the approval this click named (LEN-29) — its own signed
 * word on the result. A click it let through without asking (the level was raised meanwhile, or an
 * approval already covered it) stores nothing, and settings must not list an approval it does not hold.
 */
function machineRemembered(reply: MachineResultFrame): boolean {
  return (reply.type === 'exec_result' || reply.type === 'fs_read_result' || reply.type === 'fs_write_result') && reply.remembered === true;
}


export async function POST(request: Request, context: Params) {
  if (!isLocalEnvsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  try {
    const { challengeId } = await context.params;
    const elsewhere = await replayIfHeldElsewhere(request, challengeId);
    if (elsewhere) return elsewhere;
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;

    const body = await request.json().catch(() => null);
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) return NextResponse.json({ error: `decision (allow | deny) is required; scope is one of ${ENV_APPROVAL_SCOPES.join(' | ')}` }, { status: 400 });

    const now = Date.now();
    const loaded = await loadForOwner(request, challengeId, auth.userId, now);
    if (!loaded.ok) return loaded.response;
    const { pending } = loaded;
    const store = getPendingApprovalStore();

    if (parsed.data.decision === 'deny') {
      store.take(challengeId, now);
      // A terminal waiting on this answer ends now, rather than at the question's expiry.
      peekPtyChannelRegistry()?.denyApproval(challengeId);
      auditRequest(request, { eventType: 'data.write', userId: auth.userId, resourceType: 'drive_env', resourceId: pending.envId, details: { route: 'env-bridge/approvals', operation: 'deny', challengeId } });
      const output: RequestEnvApprovalOutput = { challengeId, outcome: 'denied' };
      return NextResponse.json(output);
    }

    const actor = actorFromAuth(auth);
    const authorizeAssistantRequest = pending.assistant ? async () => {
      if (pending.principal.userId !== actor.userId) return false;
      const { canAssistantUseLocalEnvironment } = await import('@/lib/drive-envs/assistant-environment-policy');
      return canAssistantUseLocalEnvironment(actor, pending.principal.conversationId, pending.envId);
    } : undefined;
    const assistantAccessDenied = () => {
      const output: RequestEnvApprovalOutput = { challengeId, outcome: 'denied', error: 'This assistant no longer has access to the local environment. Check drive access and machine visibility.' };
      return NextResponse.json(output, { status: 403 });
    };
    if (authorizeAssistantRequest && !(await authorizeAssistantRequest())) return assistantAccessDenied();

    const scope = parsed.data.scope ?? '30d';
    /**
     * Spent before the re-issue, so two concurrent clicks cannot both run —
     * but RESTORED below when the machine never answered (Codex on #2599):
     * the owner has not decided anything, and the daemon still holds its own
     * challenge (it only spends one on a verified allow), so burning the
     * question here would leave the two disagreeing until the TTL.
     */
    if (!store.take(challengeId, Date.now())) {
      const output: RequestEnvApprovalOutput = { challengeId, outcome: 'expired' };
      return NextResponse.json(output, { status: 410 });
    }
    /** Put the question back exactly as it was, for anything that is not the owner's decision. Says whether it did: not once it has expired. */
    const restorePending = (): boolean => {
      if (pending.expiresAt <= Date.now()) return false;
      // The store is bounded: another question may have taken the freed slot while the click was out.
      return store.remember(pending, Date.now());
    };
    // A terminal waiting on this question keeps its key exchange until this click settles, even past expiry (M2).
    const terminals = peekPtyChannelRegistry();
    terminals?.beginAnswer(challengeId);
    let reply: MachineResultFrame;
    try {
      reply = await getEnvBridgeClient().sendGrant({
        envId: pending.envId,
        frame: pending.frame,
        principal: pending.principal,
        ...(authorizeAssistantRequest && { assistant: true, authorizeAssistantRequest }),
        // The decision and the scope, signed INTO the grant: the whole of a click (LEN-1).
        approvalIntent: { challengeId, scope, expiresAt: pending.expiresAt },
      });
    } catch (error) {
      terminals?.endAnswer(challengeId);
      const kind = error instanceof EnvBridgeError ? error.kind : 'error';
      auditRequest(request, { eventType: 'data.write', userId: auth.userId, resourceType: 'drive_env', resourceId: pending.envId, details: { route: 'env-bridge/approvals', operation: 'allow', challengeId, scope, outcome: 'failed', error: kind } });
      // A final `denied`: the question is answered, so it is not put back.
      if (kind === 'assistant_access_denied') return assistantAccessDenied();
      // The machine never answered, so the owner never decided: the question stands.
      const restored = restorePending();
      const output: RequestEnvApprovalOutput = { challengeId, outcome: 'failed', scope, error: kind };
      // Only when the grant provably never left this server is the click not the owner's final answer:
      // the card keeps the question answerable and says the computer could not be reached. A timeout
      // or a dropped connection may come AFTER the machine ran it (and spent its challenge), and a
      // server-side refusal would fail the same way on every retry, so those stay final, as before.
      const response: EnvApprovalClickResponse = restored && GRANT_NEVER_SENT.has(kind) ? { ...output, restored: true, unreachable: true } : output;
      return NextResponse.json(response, { status: 502 });
    }
    // A daemon that predates one-click approvals could not USE the click (`approval_unproven`): the
    // owner decided nothing the machine could consume, so the question goes back exactly as it was
    // and the terminal on that computer can still answer it. Burning it here is the #2599 failure —
    // a refusal the owner could not even retry. The same for `approval_mismatch` (LEN-17): the
    // machine still holds its challenge, so the card must still be able to answer it. Restored only
    // while it has not expired (`restorePending`), and the response says so (`restored: true`): the
    // card then keeps the question answerable instead of submitting this as the final answer.
    const stands = approvalQuestionStands(reply);
    const restored = stands && restorePending();
    const output = outcomeOf(challengeId, scope, reply);
    // A terminal waiting on this answer (M2) takes the machine's verified reply and opens on its own
    // stream — unless the question was restored, in which case it keeps waiting for the next answer.
    // A standing question that could NOT be restored is lost: the terminal settles with the refusal.
    terminals?.completeApproval(challengeId, reply, { restored });
    terminals?.endAnswer(challengeId);
    // The MIRROR (GA wave 3, leaf 5): the machine remembered this approval
    // (it ran on a byte-compared match, under the challenge id, for every
    // scope but `once`), so the server records what the owner can now see and
    // revoke. Visibility only: nothing here can widen what runs. Only when the
    // machine's SIGNED result says it stored it (LEN-29).
    // A request the machine can never remember — a terminal, or a command on
    // its always-ask list (`coverage: never`) — is not mirrored: there is
    // nothing on the machine for a revoke to name.
    if (output.outcome === 'allowed' && machineRemembered(reply) && scope !== 'once' && pending.pending.request.op !== 'pty_open' && pending.pending.coverage !== 'never') {
      const frozen = pending.pending.request;
      // A chat- or session-scoped row is tied to the daemon process that holds it (its last hello's epoch, Codex P2 #7).
      const epoch = scope === 'session' || scope === 'chat' ? ((await (await getDriveEnvStore()).findLocalByEnvId(pending.envId))?.daemonEpoch ?? null) : null;
      const argv = frozen.op === 'exec' ? [frozen.cmd ?? '', ...(frozen.args ?? [])].join(' ') : frozen.paths.join(', ');
      // Stamped when the row is WRITTEN, after the machine answered — not when the click started. The hello reconcile
      // (LEN-36) never drops a click row written after the hello arrived; a click that started before a reconnect and
      // landed after it must count as newer than that hello's list. The EXPIRY still runs from the click (`now`): the
      // machine stored the approval before it ran the command, so a long command must not stretch the listed lifetime.
      const rememberedAt = Date.now();
      const expiresAtMs = approvalExpiry(scope, now);
      try {
        await rememberEnvApproval({ id: challengeId, envId: pending.envId, userId: auth.userId, op: frozen.op, summary: `${frozen.op}: ${argv}${frozen.op === 'exec' ? ` in ${frozen.cwd}` : ''}`, scope, daemonEpoch: epoch, createdAt: new Date(rememberedAt), expiresAt: expiresAtMs === null ? null : new Date(expiresAtMs) });
      } catch (error) {
        // The machine already ran it and remembered it; the click's answer does not depend on the mirror.
        loggers.api.error('Approval mirror write failed after an allowed click', error instanceof Error ? error : new Error(String(error)));
      }
    }
    auditRequest(request, {
      eventType: 'data.write',
      userId: auth.userId,
      resourceType: 'drive_env',
      resourceId: pending.envId,
      details: { route: 'env-bridge/approvals', operation: 'allow', challengeId, scope, outcome: output.outcome, ...(output.exitCode !== undefined && { exitCode: output.exitCode }) },
    });
    const response: EnvApprovalClickResponse = restored ? { ...output, restored: true } : output;
    return NextResponse.json(response, { status: output.outcome === 'allowed' ? 200 : output.outcome === 'expired' ? 410 : 409 });
  } catch (error) {
    loggers.api.error('Failed to answer a pending environment approval', { errorType: error instanceof Error ? error.name : 'unknown' });
    return NextResponse.json({ error: 'Failed to answer the pending approval' }, { status: 500 });
  }
}

/**
 * Revoke ONE durable approval from ACCOUNT settings (Codex P1 #5, review round
 * 1). The id is the challenge id the click was answered under — what the
 * machine's file keys the approval on and what the drive route's DELETE names
 * too. OWNER-SCOPED, never drive-scoped: the reader checks
 * `drive_env_local.ownerId` and nothing else, so an owner who has since left
 * the drive can still revoke what their own machine will run, and a drive
 * admin who is not the owner cannot — the account page must never offer a
 * button that 403s for the person it is for. Rides the same signed revoke
 * frame, the same ack, and the same mirror stamps as the drive route; same
 * honest 200 / 202 / 409 shape.
 */
export async function DELETE(request: Request, context: Params) {
  if (!isLocalEnvsEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  try {
    const { challengeId: approvalId } = await context.params;
    const auth = await authenticateRequestWithOptions(request, AUTH_OPTIONS_WRITE);
    if (isAuthError(auth)) return auth.error;

    const mirrored = await (await getApprovalMirrorStore()).findById(approvalId);
    if (!mirrored) return NextResponse.json({ error: 'No approval with this id' }, { status: 404 });
    const sibling = await (await getDriveEnvStore()).findLocalByEnvId(mirrored.envId);
    if (!sibling) return NextResponse.json({ error: 'Environment not found' }, { status: 404 });

    // The OWNER only. No drive membership is consulted: this is the owner's own machine, wherever it is enrolled.
    if (sibling.ownerId !== auth.userId) {
      auditRequest(request, { eventType: 'authz.access.denied', userId: auth.userId, resourceType: 'drive_env', resourceId: mirrored.envId, details: { route: 'env-bridge/approvals', operation: 'revoke', approvalId, ownerId: sibling.ownerId }, riskScore: 0.3 });
      return NextResponse.json({ error: `Only this machine's owner (the user who enrolled it, ${sibling.ownerId}) can revoke an approval on it from account settings`, reason: 'not_owner', ownerId: sibling.ownerId }, { status: 403 });
    }

    const result = await revokeLocalEnvApproval({ envId: mirrored.envId, approvalId, reason: `revoked_by_${auth.userId}` });
    if (!result.ok) {
      if (result.reason === 'not_found') return NextResponse.json({ error: 'Environment not found' }, { status: 404 });
      return NextResponse.json({ error: 'This environment has been revoked', reason: 'revoked' }, { status: 409 });
    }
    const machine = result.machine;
    await markEnvApprovalRevoked({ id: approvalId, envId: mirrored.envId, by: auth.userId });
    if (machine.kind === 'acknowledged') await markEnvApprovalAcknowledged({ id: approvalId, envId: mirrored.envId, removed: machine.removed });
    auditRequest(request, { eventType: 'data.write', userId: auth.userId, resourceType: 'drive_env', resourceId: mirrored.envId, details: { route: 'env-bridge/approvals', operation: 'revoke', approvalId, machine: machine.kind, ...(machine.kind === 'acknowledged' && { removed: machine.removed }) } });
    if (machine.kind === 'acknowledged') return NextResponse.json({ revoked: true, machine: 'acknowledged', approvalId, removed: machine.removed });
    if (machine.kind === 'unacknowledged') {
      return NextResponse.json({ revoked: false, reason: 'unacknowledged', machine: machine.reason, error: 'The revoke was sent, but the machine did not acknowledge it in time; it may still hold this approval. It will be asked again when it reconnects.' }, { status: 202 });
    }
    return NextResponse.json({ revoked: false, reason: machine.kind, machine: machine.kind, error: 'The machine is not connected right now; the revoke is recorded and will be delivered when it reconnects, before it runs anything.' }, { status: 409 });
  } catch (error) {
    loggers.api.error('Failed to revoke an environment approval from account settings', error instanceof Error ? error : new Error(String(error)));
    return NextResponse.json({ error: 'Failed to revoke the approval' }, { status: 500 });
  }
}
