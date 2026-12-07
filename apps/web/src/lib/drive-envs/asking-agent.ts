import { conversationPageId, type ConversationPageSubject } from '@pagespace/lib/conversations/conversation-page';
import { isLocalMachineOwner } from '@pagespace/lib/permissions/local-environment-access';

/**
 * WHICH ASSISTANT IS ASKING (LEN-13, LEN-14) — the one answer both places that
 * decide a request give, so they cannot disagree about which agent a request
 * belongs to:
 *
 *   null        the global assistant — "Your assistant" in an exception;
 *   a page id   a conversation on that agent page;
 *   undefined   no agent is asking: the computer's OWNER typing into their own
 *               terminal pane (LEN-21) — never a conversation row.
 *
 * WHERE REACH IS DECIDED (`assistant-environment-policy.ts`) reads it from the
 * conversation a turn names, or from the page a tool call already knows; WHERE
 * A GRANT IS SIGNED (`bridge-client.ts`) reads it from the conversation the
 * grant will name — never from a caller's say-so.
 *
 * THE BUILT-IN IMAGO IS "YOUR ASSISTANT" (ADR 0007). Imago replaces the global
 * assistant one for one, but it runs as a PAGE conversation: its row names the
 * owner's Imago page. Read as an ordinary page agent, the global exception —
 * the one the settings row calls "Your assistant" — never reached it, and an
 * owner who cut their assistant off had cut off only the Classic one. So the
 * requester's own built-in Imago page is answered as the global assistant, in
 * both places. Anyone else's Imago page, and every other page, is a page.
 *
 * THE OWNER'S OWN TERMINAL IS NOT AN AGENT (LEN-21). A terminal pane the
 * owner opens names no assistant conversation, so its grant names the pseudo
 * conversation `shell:<shellId>` (`ownerShellConversationId`). That id has no
 * row, and read as a conversation it threw — so a computer with ANY exception
 * stored refused its own owner's terminal. It resolves to "no asking agent"
 * only when all three hold: no conversation row answers to the id (a row that
 * does — a client may mint conversation ids — is read as the row it is), the
 * id is a `shell:` id, and the requester IS the computer's owner. Anything
 * else still throws.
 *
 * A CONVERSATION NO EXCEPTION CAN NAME FAILS CLOSED (LEN-30). A `type='drive'`
 * conversation, and an API (`type='client'`) thread with no agent page
 * stamped, name no agent an exception could match. Neither reaches a local
 * computer today: no code path mints a drive conversation (the
 * `driveHasContext` note in `packages/db/src/schema/conversations.ts`), a
 * client thread can never be claimed into a session
 * (`claim-conversation-in-workspace.ts` refuses every type but page/global),
 * the v1 route stamps a client thread's page before its turn runs, and the
 * assistant path admits only the global and Imago conversations
 * (`resolveUserAssistantIdentity`). The rest of the code treats such a chat as
 * "not an assistant that may use a computer", so this does too: it throws
 * rather than answer "no exception", and a computer carrying exceptions
 * refuses it — the first path that lets one reach a computer must decide which
 * exception names it, instead of slipping past the owner's No access.
 *
 * FAIL CLOSED. A missing row, a read that fails, a page conversation that names
 * no page, and a built-in-assistant lookup that fails all THROW: none of them
 * is "no exception", and each caller refuses the request rather than decide
 * past it.
 */
export interface BuiltInAssistantLookup {
  /** The requester — whose built-in assistant pages count. */
  readonly userId: string;
  /** Whether `pageId` is that requester's built-in assistant page. A rejection is not "no": it propagates. */
  readonly isBuiltInAssistantPage: (pageId: string, userId: string) => Promise<boolean>;
}

/** The pseudo conversation a terminal the owner opens names in its grant (LEN-21): there is no assistant conversation behind it. */
const OWNER_SHELL_PREFIX = 'shell:';
export function ownerShellConversationId(shellId: string): string {
  return `${OWNER_SHELL_PREFIX}${shellId}`;
}

/** The computer a grant is for, as far as "is this its owner's own terminal" needs it (LEN-21). */
export interface ComputerOwnerLookup {
  /** The requester the grant is signed for. */
  readonly userId: string;
  /** The computer's owner, from the row the grant is decided on. */
  readonly ownerId: string;
}

export async function askingAgentForConversation(
  conversationId: string,
  getConversation: (conversationId: string) => Promise<ConversationPageSubject | null>,
  builtIn?: BuiltInAssistantLookup,
  computer?: ComputerOwnerLookup,
): Promise<string | null | undefined> {
  const conversation = await getConversation(conversationId);
  if (!conversation) {
    if (computer !== undefined && conversationId.startsWith(OWNER_SHELL_PREFIX) && isLocalMachineOwner(computer.userId, { ownerId: computer.ownerId })) return undefined;
    throw new Error(`Conversation ${conversationId} was not found while resolving which agent is asking`);
  }
  if (conversation.type === 'global') return null;
  // Which column names the page is defined once, for every page-scoped route alike.
  const pageId = conversationPageId(conversation);
  if (pageId === null) throw new Error(`Conversation ${conversationId} (${conversation.type}) names no page, so no exception can name its agent`);
  if (builtIn !== undefined && (await builtIn.isBuiltInAssistantPage(pageId, builtIn.userId))) return null;
  return pageId;
}

/**
 * Whether `pageId` is `userId`'s own built-in Imago page — the assistant that
 * stands in for the global one. The pointer is the user's (`user_builtin_agents`
 * keyed on the user), so nobody else's Imago page is ever named by it.
 */
export async function isRequestersBuiltInAssistantPage(pageId: string, userId: string): Promise<boolean> {
  const { findOwnImagoHomeDriveId } = await import('@/lib/ai/core/imago-agent-context');
  return (await findOwnImagoHomeDriveId(userId, pageId)) !== null;
}

/** The production lookup: the conversation's own row, the requester's built-in assistant page, and the computer's owner (LEN-21). */
export function askingAgentInProduction(conversationId: string, userId: string, ownerId: string): Promise<string | null | undefined> {
  return askingAgentForConversation(
    conversationId,
    async (id) => {
      const { conversationRepository } = await import('@/lib/repositories/conversation-repository');
      return conversationRepository.getConversation(id);
    },
    { userId, isBuiltInAssistantPage: isRequestersBuiltInAssistantPage },
    { userId, ownerId },
  );
}
