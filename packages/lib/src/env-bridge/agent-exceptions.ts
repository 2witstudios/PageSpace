/**
 * Per-agent exceptions on one computer (LEN-13).
 *
 * By default every agent the owner has may use a computer at its level. Per
 * computer, the owner can add an exception for ONE agent — the global
 * assistant, or one custom agent page:
 *
 *   No access   the agent can neither list nor address the computer.
 *   Ask me      on a Full access computer, that agent's commands and terminals
 *               still wait for a click.
 *
 * An exception can only LOWER what the computer allows. Full access is
 * therefore never an exception (`AGENT_EXCEPTION_LEVELS` is closed), and
 * `ask_me` means nothing unless the computer is at Full access
 * (`askMeApplies`). Full access for one agent while the others ask is had by
 * putting the computer at Full access and adding Ask me for the others.
 *
 * Stored on the computer's row as a jsonb array and parsed strictly: a stored
 * value with any defect reads as NO exceptions (`parseAgentExceptions` →
 * `null`), because it is written only through the validated owner-only route
 * and a damaged row must not invent a restriction for an agent nobody named.
 *
 * Pure: plain data in, plain data out.
 */
import { z } from 'zod';
import type { AccessLevel } from './access-level';

export const AGENT_EXCEPTION_LEVELS = ['no_access', 'ask_me'] as const;
export type AgentExceptionLevel = (typeof AGENT_EXCEPTION_LEVELS)[number];

const levelSchema = z.enum(AGENT_EXCEPTION_LEVELS);

/** The global assistant: the agent of a conversation that belongs to no agent page. */
const globalException = z.strictObject({ agent: z.literal('global'), level: levelSchema });
/** One custom agent page. */
const pageException = z.strictObject({ agent: z.literal('page'), pageId: z.string().min(1).max(128), level: levelSchema });

export const agentExceptionSchema = z.discriminatedUnion('agent', [globalException, pageException]);
export type AgentException = z.infer<typeof agentExceptionSchema>;

export const agentExceptionsSchema = z
  .array(agentExceptionSchema)
  .superRefine((exceptions, ctx) => {
    const keys = exceptions.map(exceptionKey);
    if (new Set(keys).size !== keys.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'an agent may have at most one exception' });
  });

/** The stored shape, or `null` for anything that is not exactly a list of well-formed exceptions with no agent named twice. */
export function parseAgentExceptions(input: unknown): AgentException[] | null {
  const parsed = agentExceptionsSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

function exceptionKey(exception: AgentException): string {
  return exception.agent === 'global' ? 'global' : `page:${exception.pageId}`;
}

/**
 * The exception that applies to a request. `agentPageId` is the agent page
 * the request's conversation belongs to, or `null` for the global assistant.
 * `null` out = no exception: the agent gets the computer's level.
 */
export function agentExceptionFor(exceptions: readonly AgentException[] | null, agentPageId: string | null): { readonly level: AgentExceptionLevel } | null {
  if (exceptions === null) return null;
  for (const exception of exceptions) {
    if (exception.agent === 'global' ? agentPageId === null : exception.pageId === agentPageId) return { level: exception.level };
  }
  return null;
}

/** An `ask_me` exception only lowers a Full access computer; at any other level the computer already asks. */
export function askMeApplies(exceptionLevel: AgentExceptionLevel, computerLevel: AccessLevel | null): boolean {
  return exceptionLevel === 'ask_me' && computerLevel === 'full_access';
}

/** The two words every surface uses for an exception. */
export const AGENT_EXCEPTION_LABELS: Readonly<Record<AgentExceptionLevel, string>> = {
  no_access: 'No access',
  ask_me: 'Ask me',
};
