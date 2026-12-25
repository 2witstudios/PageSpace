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
import type { CreationPoint } from '@/lib/monitoring/conversation-use';

/**
 * The Imago page `userId`'s new chat belongs on, or null for a chat on no page: the setting is off or cannot be read,
 * or there is no page and none can be made. Someone without a page gets one here, as at sign-in.
 */
export async function pageForNewAssistantChat(userId: string, at: CreationPoint): Promise<string | null> {
  if (!(await isFeatureEnabled('assistant_page_chats', userId).catch(() => false))) return null;

  // The daily counts show each chat made without a page; this says why. It names the place and the cause, never whose.
  const without = (reason: 'no_home' | 'failed', error?: unknown) => {
    loggers.api.warn('New assistant chat made without a page', {
      at,
      reason,
      ...(error === undefined ? {} : { error: error instanceof Error ? error.name : 'unknown' }),
    });
    return null;
  };
  try {
    const { agents } = await readBuiltinAgents(userId);
    const live = agents.find((agent) => agent.key === 'imago')?.pageId;
    if (live) return live;
    if (!(await getHomeDrive(userId))) return without('no_home');
    return (await provisionImagoAgents(userId)).agents.imago;
  } catch (error) {
    return without('failed', error);
  }
}
