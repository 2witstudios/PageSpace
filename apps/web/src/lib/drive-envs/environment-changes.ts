import { db, getAdvisoryLockPool } from '@pagespace/db/db';
import { withBlockingAdvisoryLock } from '@pagespace/db/advisory-lock';
import { eq } from '@pagespace/db/operators';
import { drives } from '@pagespace/db/schema/core';
import { writeOutUnseen } from '@pagespace/lib/agent-accounts/render-approval-body';
import {
  CREATE_ENVIRONMENT_TOOL_NAME,
  SWITCH_ENVIRONMENT_TOOL_NAME,
  createEnvironmentInputSchema,
  environmentChangeOutcomeSchema,
  isEnvironmentChangeToolName,
  switchEnvironmentInputSchema,
  type EnvironmentChangeClick,
  type EnvironmentChangeOutcome,
  type EnvironmentChangeToolName,
  type EnvironmentChangeView,
} from '@pagespace/lib/drive-envs/environment-change-wire';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { findOrProvisionHomeDriveId, moveConversationToEnvironment, type MoveConversationToEnvironmentResult } from '@/lib/agent-workspaces/agent-workspaces-runtime';
import { findServerAnsweredToolCall, type ServerAnsweredToolCall } from '@/lib/ai/core/ask-user-resume';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { resolveUserAssistantIdentity } from '@/lib/ai/core/user-assistant-identity';
import { canActorAdministerDrive, toolActor } from '@/lib/ai/tools/actor-permissions';
import { productionResolveEnvironmentTarget, resolveSandboxActorContext } from '@/lib/ai/tools/sandbox-tools-runtime';
import { resolveEligibleAssistantDefault } from './assistant-environment-default';
import { createEnvRefusalMessage } from './create-env-refusal';
import { createEnvInDrive } from './drive-envs-runtime';

/**
 * The server side of an environment change the assistant proposed: read the
 * question back, and make the change on the person's click.
 *
 * - THE QUESTION IS THE STORED TOOL CALL. The name and drive come from the
 *   assistant message this server saved, never from the click. The click only
 *   repeats what the person was shown, and is refused if that is not it.
 * - ONLY A PERSON ANSWERS. The one caller is the session-only, CSRF-checked
 *   route, and the conversation must be that person's own assistant's. A model
 *   can neither reach it nor send a result that counts: the resume merge
 *   accepts no client result for these tools.
 * - ONCE. Under a Postgres lock (web runs several instances), an answered call
 *   returns its recorded outcome and does nothing more. The lock is per
 *   CONVERSATION: recording rewrites the whole message, so two proposals on one
 *   message must take turns or one outcome is lost. If the outcome cannot be
 *   stored after a create, the call stays open; a second Allow is then refused
 *   as `name_taken`, not created twice.
 */
interface EnvironmentChangeHandler {
  /** What the person is shown, or null for an input this tool could not have been called with. */
  view(context: ToolExecutionContext, input: unknown): Promise<EnvironmentChangeView | null>;
  /** Make the change the view described. Called once, after an Allow of exactly that view. */
  apply(context: ToolExecutionContext, input: unknown, driveId: string): Promise<EnvironmentChangeOutcome>;
}

/**
 * The environment a switch goes to, as the conversation may use it NOW: through
 * the resolver bash uses, then the checks for placing a session there (not
 * paused, drive not trashed, org allows it). Null for every refusal, unexplained,
 * as everywhere an environment id is refused.
 */
async function switchTarget(context: ToolExecutionContext, environmentId: string) {
  const ctx = await resolveSandboxActorContext(context);
  if ('error' in ctx) return null;
  const actor = toolActor(context);
  const resolved = await productionResolveEnvironmentTarget({ ctx, actor, environmentId });
  if (!resolved.ok || resolved.target.kind !== 'environment') return null;
  const env = await resolveEligibleAssistantDefault(actor, environmentId, ctx);
  return env && { env, actor, origin: { requestOrigin: ctx.requestOrigin, agentPageId: ctx.agentPageId } };
}

const SWITCH_UNAVAILABLE = 'Your assistant cannot use that environment now.';
const SWITCH_REFUSALS: Record<Extract<MoveConversationToEnvironmentResult, { ok: false }>['reason'], string> = {
  environment_unavailable: `${SWITCH_UNAVAILABLE} Nothing was moved.`,
  session_limit_reached: 'You are at your active-session limit. End a session first. Nothing was moved.',
  move_failed: 'The conversation could not be moved, and stays where it was. Try again.',
  left_workspace: 'The move failed part way: this chat has left its previous workspace. Its next command starts in the default environment, or try the move again.',
};

const HANDLERS: Record<EnvironmentChangeToolName, EnvironmentChangeHandler> = {
  [CREATE_ENVIRONMENT_TOOL_NAME]: {
    async view(context, input) {
      const parsed = createEnvironmentInputSchema.safeParse(input);
      if (!parsed.success) return null;
      const driveId = parsed.data.driveId ?? (await findOrProvisionHomeDriveId(context.userId));
      // The same owner/admin bar as `POST /api/drives/[driveId]/envs`, and out of any drive the person keeps the assistant from.
      const permitted = await canActorAdministerDrive(context, driveId);
      const [drive] = permitted ? await db.select({ name: drives.name }).from(drives).where(eq(drives.id, driveId)).limit(1) : [];
      return {
        title: 'Create a cloud environment?',
        name: writeOutUnseen(parsed.data.name),
        driveId,
        driveName: drive ? writeOutUnseen(drive.name) : null,
        consequence: "It counts toward the environment limit of the plan that pays for this drive, and using it counts toward that plan's usage.",
        blocked: drive ? null : 'You need to be an owner or admin of the drive, and your assistant must be allowed to use it.',
      };
    },
    async apply(context, input, driveId) {
      const { name } = createEnvironmentInputSchema.parse(input);
      const result = await createEnvInDrive({ driveId, name, createdBy: context.userId });
      if (!result.ok) {
        const reason = result.reason === 'quota_exceeded' ? result.denial : result.reason;
        return { outcome: 'refused', reason, message: `${createEnvRefusalMessage(result).replace(/\.$/, '')}. Nothing was created.` };
      }
      return {
        outcome: 'allowed',
        environment: { id: result.env.id, label: result.env.name, substrate: 'sprite', driveId },
        message: 'The person allowed it and the environment was created. Pass environment.id as environmentId to use it.',
      };
    },
  },
  [SWITCH_ENVIRONMENT_TOOL_NAME]: {
    async view(context, input) {
      const parsed = switchEnvironmentInputSchema.safeParse(input);
      if (!parsed.success) return null;
      const { environmentId } = parsed.data;
      const target = await switchTarget(context, environmentId);
      const [drive] = target ? await db.select({ name: drives.name }).from(drives).where(eq(drives.id, target.env.driveId)).limit(1) : [];
      const title = 'Move this chat to another environment?';
      if (!target || !drive) {
        return { title, name: writeOutUnseen(environmentId), driveId: null, environmentId, driveName: null, consequence: '', blocked: SWITCH_UNAVAILABLE };
      }
      const { label, substrate, driveId } = target.env;
      return {
        title,
        name: writeOutUnseen(label),
        driveId,
        environmentId,
        driveName: writeOutUnseen(drive.name),
        consequence:
          `This chat continues on ${substrate === 'local' ? 'this computer' : 'this cloud environment'}, without the files and running shells of the machine it uses now. Those stay as they are. ` +
          'Only this chat moves, and your default environment does not change. ' +
          (substrate === 'local'
            ? "The computer's own setting for what your assistant must ask you first still applies."
            : 'Using it counts toward the plan that pays for its drive.'),
        blocked: null,
      };
    },
    async apply(context, input) {
      const { environmentId } = switchEnvironmentInputSchema.parse(input);
      // Asked again here, not carried over from the view: reach is decided at the moment of the move.
      const target = await switchTarget(context, environmentId);
      const moved: MoveConversationToEnvironmentResult = target && context.conversationId
        ? await moveConversationToEnvironment({ conversationId: context.conversationId, actor: target.actor, environmentId, origin: target.origin })
        : { ok: false, reason: 'environment_unavailable' };
      if (!target || !moved.ok) {
        const reason = moved.ok ? 'environment_unavailable' : moved.reason;
        return { outcome: 'refused', reason, message: SWITCH_REFUSALS[reason] };
      }
      const { label, substrate, driveId } = target.env;
      return {
        outcome: 'allowed',
        environment: { id: environmentId, label, substrate, driveId },
        workspaceId: moved.workspaceId,
        message: moved.moved
          ? 'The person allowed it. This conversation now runs in this environment: omit environmentId to use it. Files and shells on the previous machine stayed there.'
          : 'This conversation already runs in this environment: omit environmentId to use it.',
      };
    },
  },
};

export interface EnvironmentChangeRef {
  readonly actor: AccessActor;
  readonly conversationId: string;
  readonly toolCallId: string;
}

type OpenChange = { context: ToolExecutionContext; call: ServerAnsweredToolCall; tool: EnvironmentChangeToolName };

async function openChange({ actor, conversationId, toolCallId }: EnvironmentChangeRef): Promise<OpenChange | null> {
  const assistant = await resolveUserAssistantIdentity(actor, conversationId);
  if (!assistant) return null;
  const pageId = assistant.kind === 'imago' ? assistant.agentPageId : null;
  const call = await findServerAnsweredToolCall({ conversationId, pageId, toolCallId });
  if (!call || !isEnvironmentChangeToolName(call.toolName)) return null;
  const context: ToolExecutionContext = {
    userId: actor.userId,
    accessActor: actor,
    conversationId,
    chatSource: pageId === null ? { type: 'global' } : { type: 'page', agentPageId: pageId },
  };
  return { context, call, tool: call.toolName };
}

/** The outcome already recorded on a call, or null while it is open. */
function recordedOutcome(call: ServerAnsweredToolCall): EnvironmentChangeOutcome | null {
  if (call.output === undefined) return null;
  const parsed = environmentChangeOutcomeSchema.safeParse(call.output);
  // Whatever is there, the question was answered: never treat it as open again.
  return parsed.success ? parsed.data : { outcome: 'refused', reason: 'already_answered', message: 'This request was already answered.' };
}

export type ReadEnvironmentChangeResult =
  | { status: 'not_found' }
  | { status: 'answered'; outcome: EnvironmentChangeOutcome }
  | { status: 'open'; view: EnvironmentChangeView };

export async function readEnvironmentChange(ref: EnvironmentChangeRef): Promise<ReadEnvironmentChangeResult> {
  const open = await openChange(ref);
  if (!open) return { status: 'not_found' };
  const outcome = recordedOutcome(open.call);
  if (outcome) return { status: 'answered', outcome };
  const view = await HANDLERS[open.tool].view(open.context, open.call.input);
  return view ? { status: 'open', view } : { status: 'not_found' };
}

export type AnswerEnvironmentChangeResult =
  | { status: 'not_found' }
  /** The change is no longer the one the person was looking at. Nothing happened; show it again. */
  | { status: 'changed' }
  /** Another click in this conversation is still running. */
  | { status: 'busy' }
  | { status: 'answered'; tool: EnvironmentChangeToolName; outcome: EnvironmentChangeOutcome; replayed: boolean; view: EnvironmentChangeView | null }
  /** The click was carried out, but its outcome could not be stored on the call, which stays open. */
  | { status: 'unrecorded'; tool: EnvironmentChangeToolName; outcome: EnvironmentChangeOutcome; view: EnvironmentChangeView; error: unknown };

/** How long a second click waits for the first before it is told to try again. */
const LOCK_WAIT_MS = 10_000;

export async function answerEnvironmentChange(ref: EnvironmentChangeRef, click: EnvironmentChangeClick): Promise<AnswerEnvironmentChangeResult> {
  const answer = async (): Promise<AnswerEnvironmentChangeResult> => {
    const open = await openChange(ref);
    if (!open) return { status: 'not_found' };
    const { context, call, tool } = open;
    const recorded = recordedOutcome(call);
    if (recorded) return { status: 'answered', tool, outcome: recorded, replayed: true, view: null };

    const view = await HANDLERS[tool].view(context, call.input);
    if (!view) return { status: 'not_found' };

    let outcome: EnvironmentChangeOutcome;
    if (view.blocked !== null) {
      outcome = { outcome: 'refused', reason: 'not_permitted', message: `${view.blocked} Nothing was changed.` };
    } else if (click.decision === 'deny') {
      outcome = { outcome: 'denied', message: 'The person pressed Deny. Nothing was changed. Do not propose it again unless they ask.' };
    } else if (view.driveId === null || click.shown.name !== view.name || click.shown.driveId !== view.driveId || click.shown.environmentId !== view.environmentId) {
      return { status: 'changed' };
    } else {
      outcome = await HANDLERS[tool].apply(context, call.input, view.driveId);
    }
    try {
      await call.record(outcome);
    } catch (error) {
      return { status: 'unrecorded', tool, outcome, view, error };
    }
    return { status: 'answered', tool, outcome, replayed: false, view };
  };

  const locked = await withBlockingAdvisoryLock(getAdvisoryLockPool(), `environment-change:${ref.conversationId}`, answer, { timeoutMs: LOCK_WAIT_MS });
  if (locked.outcome === 'lock_busy') return { status: 'busy' };
  if (locked.outcome === 'connection_error') throw locked.error;
  return locked.result;
}
