import type { UIMessage } from 'ai';

/** apps/web's first-run state (apps/web/src/app/api/onboarding/route.ts). */
export const ONBOARDING = '/api/onboarding';

export const invitationPath = (driveId: string): string => `${ONBOARDING}/invitation?driveId=${encodeURIComponent(driveId)}`;

/**
 * Where a person is with their first conversation. `loading` until the server answers;
 * `off` when it does not apply to them: the feature is off, or the read failed.
 */
export type FirstConversation =
  | { readonly status: 'loading' | 'off' | 'done' }
  /** Not finished or skipped. `conversationId` is their first conversation, once they have started one. */
  | { readonly status: 'open'; readonly conversationId: string | null };

export const firstConversationFrom = (body: unknown): FirstConversation => {
  const state = typeof body === 'object' && body !== null ? (body as { readonly firstConversation?: unknown }).firstConversation : null;
  if (typeof state !== 'object' || state === null) return { status: 'off' };
  const { completed, conversationId } = state as { readonly completed?: unknown; readonly conversationId?: unknown };
  if (completed !== false) return { status: 'done' };
  return { status: 'open', conversationId: typeof conversationId === 'string' ? conversationId : null };
};

/** Who added the person to a drive; null for a drive of their own, or one nobody added them to. */
export type Invitation = { readonly invitedBy: string | null };

export const invitationFrom = (body: unknown): Invitation | null => {
  const invitation = typeof body === 'object' && body !== null ? (body as { readonly invitation?: unknown }).invitation : null;
  if (typeof invitation !== 'object' || invitation === null) return null;
  const { invitedBy } = invitation as { readonly invitedBy?: unknown };
  return { invitedBy: typeof invitedBy === 'string' && invitedBy.trim() !== '' ? invitedBy.trim() : null };
};

/** "Sam" of "Sam Rivera", for a greeting; null when there is no name to use. */
export const firstNameOf = (name: string | null | undefined): string | null => name?.trim().split(/\s+/)[0] || null;

export type MadeAgent = { readonly id: string; readonly title: string; readonly driveId: string };

type Part = { readonly type?: string; readonly toolName?: string; readonly state?: string; readonly input?: unknown; readonly output?: unknown };

const objectOf = (value: unknown): Readonly<Record<string, unknown>> => {
  if (typeof value === 'object' && value !== null) return value as Readonly<Record<string, unknown>>;
  if (typeof value !== 'string') return {};
  try {
    return objectOf(JSON.parse(value) as object);
  } catch {
    return {};
  }
};

/** The agent a finished `create_page` call made, called directly or through `execute_tool`. */
const agentMadeBy = (part: Part): MadeAgent | null => {
  if (part.state !== 'output-available') return null;
  const called = part.toolName ?? part.type?.replace(/^tool-/, '');
  const wrapped = called === 'execute_tool';
  if ((wrapped ? objectOf(part.input).tool_name : called) !== 'create_page') return null;
  const output = objectOf(part.output);
  const page = wrapped && output.result !== undefined ? objectOf(output.result) : output;
  return page.type === 'AI_CHAT' && typeof page.id === 'string' && typeof page.title === 'string' && typeof page.driveId === 'string'
    ? { id: page.id, title: page.title, driveId: page.driveId }
    : null;
};

/** Imago teaches one habit in each reply, beginning with the reply that makes the agent. */
const HABITS = 3;

/**
 * What the conversation has reached, read from its own messages, so a refresh or another
 * device reads the same: the first agent made, and whether the lessons are over.
 */
export const progressOf = (messages: readonly UIMessage[]): { readonly agent: MadeAgent | null; readonly taught: boolean } => {
  let agent: MadeAgent | null = null;
  let replies = 0;
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const part of message.parts ?? []) agent ??= agentMadeBy(part as Part);
    if (agent !== null) replies += 1;
  }
  return { agent, taught: replies >= HABITS };
};

/**
 * Whether the Hello screen takes the chat home: Imago's own chat, in someone's first run,
 * before they have started it, unless they opened a conversation themselves.
 */
export const showsHello = ({ section, state, otherAgent, opened }: {
  readonly section: string;
  readonly state: FirstConversation;
  /** The chat talks to an agent other than Imago. */
  readonly otherAgent: boolean;
  /** A conversation was chosen, from History or a link. */
  readonly opened: boolean;
}): boolean => section === 'chat' && state.status === 'open' && state.conversationId === null && !otherAgent && !opened;
