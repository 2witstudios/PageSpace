/**
 * WHERE A NEW ASSISTANT CHAT GOES: on the person's own Imago page. Every place that makes one asks here.
 *
 * A chat that already exists is never asked about: its own row says where it is.
 */
import { loggers } from '@pagespace/lib/logging/logger-config';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { provisionHomeDriveIfNeeded } from '@pagespace/lib/onboarding/home-drive';
import { getHomeDrive } from '@pagespace/lib/services/drive-service';
import { readBuiltinAgents } from '@/lib/agents/builtin-agent-pointers';

/** The places that start a chat with the assistant; the log names them. */
export type CreationPoint = 'workspace' | 'new-workspace' | 'agent-tool' | 'voice';

/** A new chat's page could not be settled, so nothing is made or charged: they try again. */
export class NewChatPlaceUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super("Your new chat couldn't be started just now. Nothing was charged. Try again.", options);
    this.name = 'NewChatPlaceUnavailableError';
  }
}

/** The answer of a route that could not settle a new chat's page. */
export const newChatUnavailableBody = (error: NewChatPlaceUnavailableError) =>
  ({ error: error.message, code: 'new_chat_unavailable' }) as const;

/** Everyone has a Home from sign-in. Someone whose Home could not be made then gets it here, the same way. */
const homeDriveIdOf = async (userId: string): Promise<string> =>
  (await getHomeDrive(userId))?.id ?? (await provisionHomeDriveIfNeeded(userId)).driveId;

const liveImagoPage = async (userId: string): Promise<string | null> =>
  (await readBuiltinAgents(userId)).agents.find((agent) => agent.key === 'imago')?.pageId ?? null;

/**
 * The Imago page `userId`'s new chat belongs on. Someone without a page, or without a Home for it, gets one here, as at
 * sign-in. Throws {@link NewChatPlaceUnavailableError} when there is none and none can be made.
 */
export async function pageForNewAssistantChat(userId: string, at: CreationPoint): Promise<string> {
  try {
    const live = await liveImagoPage(userId);
    if (live) return live;
    await homeDriveIdOf(userId);
    return (await provisionImagoAgents(userId)).agents.imago;
  } catch (error) {
    // Names the place and the cause, never whose.
    loggers.api.warn('No page for a new assistant chat', { at, error: error instanceof Error ? error.name : 'unknown' });
    throw new NewChatPlaceUnavailableError({ cause: error });
  }
}
