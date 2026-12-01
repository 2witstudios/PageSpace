import type { DriveEnvDTO } from '@pagespace/lib/drive-envs/env-contract';
import { buildSessionEnvironmentPrompt } from './session-environment-prompt';

/**
 * Is this conversation's bound session on a LOCAL environment? (GA wave 2)
 *
 * The `request_env_approval` tool is injected at route level ONLY when the
 * answer is yes: a Sprite session can never produce a `local_approval_required`
 * result, so advertising the tool there would only invite a call that has
 * nothing to answer. The lookup is the same one the sandbox eligibility gate
 * makes (the session a conversation is bound to), then the env row's
 * substrate. Any failure — no session, no env, a Sprite env, a lookup error —
 * is "not local": the tool is simply not offered, never offered by default.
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
 * every transform, never in `tool_search` / `execute_tool` — and ONLY when the
 * bound session is on a local environment. Returns the tools to use and the
 * names the turn must pause on (ask_user always; the approval tool when injected).
 */
export async function withEnvApprovalTool<T extends Record<string, unknown>>(
  tools: T,
  conversationId: string | undefined,
): Promise<{ tools: T; pauseToolNames: string[]; injected: boolean; environmentPrompt: string }> {
  const { ASK_USER_TOOL_NAME } = await import('@/lib/ai/tools/ask-user-tools');
  const pauseToolNames = [ASK_USER_TOOL_NAME];
  // The SESSION ENVIRONMENT block rides the same call (and the same gating:
  // no conversation id, no sandbox tools, no block), so both turns pick it up
  // without a second copy-pasted lookup.
  const [binding, environmentPrompt] = await Promise.all([
    resolveLocalEnvBindingForConversation(conversationId),
    resolveSessionEnvironmentPromptForConversation(conversationId),
  ]);
  if (binding === null) return { tools, pauseToolNames, injected: false, environmentPrompt };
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
