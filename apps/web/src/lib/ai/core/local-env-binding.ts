import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import type { DriveEnvDTO } from '@pagespace/lib/drive-envs/env-contract';
import { ADDRESSED_SANDBOX_TOOL_NAMES } from '@/lib/ai/tools/sandbox-tools';
import { buildSessionEnvironmentPrompt } from './session-environment-prompt';

/**
 * Is this conversation's bound session on a LOCAL environment? (GA wave 2)
 *
 * Ordinary agents use this bound-session check. User assistants additionally
 * check whether they can reach an explicit local target.

 */
export interface LocalEnvBinding {
  readonly envId: string;
}

export interface LocalEnvBindingDeps {
  readonly findSessionForConversation: (conversationId: string) => Promise<{ envId: string | null } | null>;
  readonly findEnv: (envId: string) => Promise<{ substrate: string } | null>;
}

export async function resolveLocalEnvBinding(conversationId: string | undefined, deps: LocalEnvBindingDeps): Promise<LocalEnvBinding | null> {
  if (!conversationId) return null;
  try {
    const session = await deps.findSessionForConversation(conversationId);
    if (!session || session.envId === null) return null;
    const env = await deps.findEnv(session.envId);
    if (!env || env.substrate !== 'local') return null;
    return { envId: session.envId };
  } catch {
    return null;
  }
}

/** The production binding: the agent-session store and the drive-env store, both loaded lazily (the chat pipeline must not import them at module load). */
export async function resolveLocalEnvBindingForConversation(conversationId: string | undefined): Promise<LocalEnvBinding | null> {
  return resolveLocalEnvBinding(conversationId, {
    findSessionForConversation: async (id) => {
      const { findSessionForConversation } = await import('@/lib/agent-workspaces/agent-workspaces-runtime');
      return findSessionForConversation(id);
    },
    findEnv: async (envId) => {
      const { getDriveEnvStore } = await import('@/lib/drive-envs/drive-envs-runtime');
      return (await getDriveEnvStore()).findById(envId);
    },
  });
}

/**
 * The Tier B tool, injected ONCE for both chat turns (the turn-duplication
 * ratchet forbids copying it). With the same discipline as `ask_user`: after
 * every transform and outside the tool catalog, when the conversation can ask
 * a local machine to execute an operation. Returns the tools to use and the
 * names the turn must pause on (ask_user always; the approval tool when injected).
 *
 * The person's own assistant is also offered the environment changes
 * (`create_environment`, `switch_environment`), when its catalog holds `bash`: so
 * never in read-only mode, nor where code execution is off or the plan has none.
 * An unavailable machine of its own does not take `bash` away while another
 * environment is in reach (`resolveSandboxToolEligibilityForConversation`), which
 * is exactly when there is somewhere to switch to. `injected` is about
 * the approval tool alone.
 */
export async function withEnvApprovalTool<T extends Record<string, unknown>>(
  turnTools: T,
  conversationId: string | undefined,
  assistant?: { actor: AccessActor; toolCatalog: Record<string, unknown> },
): Promise<{ tools: T; pauseToolNames: string[]; injected: boolean; environmentPrompt: string }> {
  const { ASK_USER_TOOL_NAME } = await import('@/lib/ai/tools/ask-user-tools');
  const pauseToolNames = [ASK_USER_TOOL_NAME];
  let tools = turnTools;
  if (assistant && conversationId && assistant.toolCatalog.bash) {
    const { environmentChangeTools } = await import('@/lib/ai/tools/environment-change-tools');
    tools = { ...tools, ...environmentChangeTools } as T;
    pauseToolNames.push(...Object.keys(environmentChangeTools));
  }
  // The SESSION ENVIRONMENT block rides the same call (and the same gating:
  // no conversation id, no sandbox tools, no block), so every caller picks it up
  // without a second copy-pasted lookup.
  let bindingAllowed = false;
  let environmentPrompt = '';
  let alternateLocal = false;
  if (assistant) {
    const { findSessionForConversation } = await import('@/lib/agent-workspaces/agent-workspaces-runtime');
    const { listGlobalAssistantEnvironments } = await import('@/lib/drive-envs/drive-envs-runtime');
    const { resolveAssistantEnvironment } = await import('@/lib/drive-envs/assistant-environment-policy');
    const session = conversationId ? await findSessionForConversation(conversationId) : null;
    const { actor, toolCatalog } = assistant;
    const addressedTools = ADDRESSED_SANDBOX_TOOL_NAMES.some((name) => Boolean(toolCatalog[name]));
    const [bound, alternate] = await Promise.all([
      // The conversation names the asking agent (LEN-13), so a page agent the owner cut off is refused here too.
      session?.envId ? resolveAssistantEnvironment(actor, session.envId, { conversationId }) : null,
      addressedTools ? listGlobalAssistantEnvironments(actor, { conversationId }) : [],
    ]);
    bindingAllowed = bound?.substrate === 'local';
    alternateLocal = alternate.some((env) => env.substrate === 'local');
    if (bound) environmentPrompt = await resolveSessionEnvironmentPromptForConversation(conversationId);
    else if (session?.envId) environmentPrompt = 'SESSION ENVIRONMENT: The bound environment is unavailable to this assistant. The binding remains in place. Call list_environments for the ones you can reach, and propose moving this conversation with switch_environment.';
  } else {
    const [binding, prompt] = await Promise.all([
      resolveLocalEnvBindingForConversation(conversationId),
      resolveSessionEnvironmentPromptForConversation(conversationId),
    ]);
    bindingAllowed = binding !== null;
    environmentPrompt = prompt;
  }
  if (!bindingAllowed && !alternateLocal) return { tools, pauseToolNames, injected: false, environmentPrompt };
  const { envApprovalTools, REQUEST_ENV_APPROVAL_TOOL_NAME } = await import('@/lib/ai/tools/env-approval-tools');
  pauseToolNames.push(REQUEST_ENV_APPROVAL_TOOL_NAME);
  return { tools: { ...tools, ...envApprovalTools } as T, pauseToolNames, injected: true, environmentPrompt };
}

/**
 * The per-turn SESSION ENVIRONMENT block for a conversation whose session was
 * started in an environment, cloud or local, or `''` when it was not.
 *
 * The same lookup as `resolveLocalEnvBinding` (the conversation's bound
 * session, then its env), shared by both chat turns because the
 * turn-duplication ratchet forbids copying it. Every failure is "no block",
 * never a guess: the model is told where it runs only when the server knows.
 */
export interface SessionEnvironmentPromptDeps {
  readonly findSessionForConversation: (conversationId: string) => Promise<{ envId: string | null } | null>;
  readonly readEnv: (envId: string) => Promise<DriveEnvDTO | null>;
}

export async function resolveSessionEnvironmentPrompt(
  conversationId: string | undefined,
  deps: SessionEnvironmentPromptDeps,
): Promise<string> {
  if (!conversationId) return '';
  try {
    const session = await deps.findSessionForConversation(conversationId);
    if (!session || session.envId === null) return '';
    const env = await deps.readEnv(session.envId);
    if (!env) return '';
    return buildSessionEnvironmentPrompt(
      env.substrate === 'local'
        ? {
            conversationId,
            name: env.name,
            substrate: 'local',
            machineLabel: env.label,
            connection: env.status,
            paused: env.paused,
            allowedOps: env.serverPolicy.ops,
          }
        : { conversationId, name: env.name, substrate: 'sprite', machineLabel: null, connection: null, paused: false, allowedOps: null },
    );
  } catch {
    return '';
  }
}

/** The production lookup: the agent-session store, then the env as a DTO (a local env's live facts joined). */
export async function resolveSessionEnvironmentPromptForConversation(conversationId: string | undefined): Promise<string> {
  return resolveSessionEnvironmentPrompt(conversationId, {
    findSessionForConversation: async (id) => {
      const { findSessionForConversation } = await import('@/lib/agent-workspaces/agent-workspaces-runtime');
      return findSessionForConversation(id);
    },
    readEnv: async (envId) => {
      const { getDriveEnvStore, readEnvDTO } = await import('@/lib/drive-envs/drive-envs-runtime');
      const row = await (await getDriveEnvStore()).findById(envId);
      return row ? readEnvDTO(row) : null;
    },
  });
}
