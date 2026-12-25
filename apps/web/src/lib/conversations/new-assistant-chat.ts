/**
 * WHERE A NEW ASSISTANT CHAT GOES: on the person's own Imago page, or on no page.
 *
 * Every place that makes one asks here, so that one setting (`assistant_page_chats`) moves them all together. A chat
 * that already exists is never asked about: its own row says where it is.
 */
import { isFeatureEnabled } from '@pagespace/lib/feature-flags/feature-flag-repository';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { provisionImagoAgents } from '@pagespace/lib/agents/provision-imago-agents';
import { getHomeDrive } from '@pagespace/lib/services/drive-service';
import { readBuiltinAgents } from '@/lib/agents/builtin-agent-pointers';
import { findOwnImagoHomeDriveId } from '@/lib/ai/core/imago-agent-context';
import type { CreationPoint } from '@/lib/monitoring/conversation-use';

const SETTING = 'assistant_page_chats';

/**
 * A new chat's page could not be settled where the person has been shown who pays. On no page the chat would spend
 * elsewhere, so nothing is made or charged: they try again.
 */
export class NewChatPlaceUnavailableError extends Error {
  constructor() {
    super("Your new chat couldn't be started just now. Nothing was charged. Try again.");
    this.name = 'NewChatPlaceUnavailableError';
  }
}

/** The places that charge, or choose, what the picker showed (`driveForNewAssistantChat`). */
const SHOWS_WHO_PAYS: ReadonlySet<CreationPoint> = new Set<CreationPoint>(['first-message', 'wallet-choice']);

const liveImagoPage = async (userId: string): Promise<string | null> =>
  (await readBuiltinAgents(userId)).agents.find((agent) => agent.key === 'imago')?.pageId ?? null;

/**
 * The Imago page `userId`'s new chat belongs on, or null for a chat on no page: the setting is off or cannot be read,
 * or there is no page and none can be made. Where who pays was shown, a setting that cannot be read and a page that
 * cannot be made throw {@link NewChatPlaceUnavailableError} instead. Someone without a page gets one here, as at sign-in.
 */
export async function pageForNewAssistantChat(userId: string, at: CreationPoint): Promise<string | null> {
  // The daily counts show each chat made without a page; this says why. It names the place and the cause, never whose.
  const without = (reason: 'setting_unreadable' | 'no_home' | 'failed', error?: unknown) => {
    loggers.api.warn('New assistant chat has no page', {
      at,
      reason,
      ...(error === undefined ? {} : { error: error instanceof Error ? error.name : 'unknown' }),
    });
    // Without a Home the picker names no other drive either (`driveForNewAssistantChat`).
    if (reason !== 'no_home' && SHOWS_WHO_PAYS.has(at)) throw new NewChatPlaceUnavailableError();
    return null;
  };
  try {
    if (!(await isFeatureEnabled(SETTING, userId))) return null;
  } catch (error) {
    return without('setting_unreadable', error);
  }
  try {
    const live = await liveImagoPage(userId);
    if (live) return live;
    if (!(await getHomeDrive(userId))) return without('no_home');
    return (await provisionImagoAgents(userId)).agents.imago;
  } catch (error) {
    return without('failed', error);
  }
}

/**
 * The drive `userId`'s next new chat will spend in when it goes on the Imago page, for showing before there is a chat;
 * null when it goes on no page. Makes nothing: a page still to be made will be in Home. Throws when the setting cannot
 * be read, or the drive of its page is not found: naming the drive in view could name the wrong one.
 */
export async function driveForNewAssistantChat(userId: string): Promise<string | null> {
  if (!(await isFeatureEnabled(SETTING, userId))) return null;
  const live = await liveImagoPage(userId);
  const driveId = (live && (await findOwnImagoHomeDriveId(userId, live))) || ((await getHomeDrive(userId))?.id ?? null);
  if (live && !driveId) throw new NewChatPlaceUnavailableError();
  return driveId;
}
