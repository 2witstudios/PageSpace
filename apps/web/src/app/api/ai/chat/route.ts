import { handleChatTurn } from '@/lib/ai/chat-pipeline/handle-chat-turn';
import { getAiChatSettings, patchAiChatSettings } from './chat-settings-handlers';

// Allow streaming responses up to 5 minutes for complex AI agent interactions
export const maxDuration = 300;

/**
 * POST — one chat turn, on the page `chatId` names. The one address every chat is sent to.
 */
export async function POST(request: Request) {
  return handleChatTurn(request);
}

/**
 * GET/PATCH — AI PROVIDER SETTINGS, which have nothing to do with a chat turn.
 *
 * Re-exported rather than moved to their own URL: the wire contract is frozen
 * and the churn would buy nothing. What this does buy is that the file named
 * after the chat route is about the chat route again — the settings CRUD that
 * made up 250 of its 306 lines now lives beside it, under its own name.
 */
export { getAiChatSettings as GET, patchAiChatSettings as PATCH };
