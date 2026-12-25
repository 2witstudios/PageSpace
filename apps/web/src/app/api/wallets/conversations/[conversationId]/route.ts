import { NextResponse } from 'next/server';
import { z } from 'zod';
import { auditRequest } from '@pagespace/lib/audit/audit-log';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { getConversationSpend, getDriveSpend, setConversationSpend } from '@pagespace/lib/services/drive-wallet-service';
import { credentialRefusalFor } from '@pagespace/lib/permissions/wallet-access';
import { actorFromAuth } from '@/lib/auth/request-actor';
import { conversationRepository } from '@/lib/repositories/conversation-repository';
import { driveForNewAssistantChat, NewChatPlaceUnavailableError, pageForNewAssistantChat } from '@/lib/conversations/new-assistant-chat';
import { findOwnImagoHomeDriveId } from '@/lib/ai/core/imago-agent-context';
import { ownImagoPageOf } from '@/lib/ai/chat-pipeline/imago-page-turn';
import { isNewConversationId, ConversationOwnershipError, ConversationHistoryDeletedError } from '@/lib/repositories/conversation-id';
import { resolveOrCreateConversation } from '@/lib/repositories/resolve-or-create-conversation';
import { authenticateRequestWithOptions, isAuthError } from '@/lib/auth';
import { callerOf, countCreated, countNotCreated } from '@/lib/monitoring/conversation-use';
import { safeParseBody } from '@/lib/validation/parse-body';
import { WALLET_READ_AUTH, WALLET_WRITE_AUTH, refuseScopedTokenForAccountRead, walletCredentialOf, walletErrorResponse } from '@/lib/wallets/wallet-route';

/**
 * A conversation's spend source (Spec SPEND-2, SPEND-3, SPEND-4).
 *
 * GET  the stored choice, the wallets the caller may pick here, and what the next call would
 *      spend as the gate decides it now (the chip, before the first message). The 404 of a chat not
 *      saved yet names `newChatDriveId` when a new assistant chat spends in a drive of its own.
 * PUT  choose a wallet (`walletId`) or clear the choice (`null`). The only writer of the choice:
 *      a turn never changes it. The wallet must be one the caller may spend in this
 *      conversation's drive now (400 otherwise); the gate re-checks it on every call and refuses
 *      it if it stops being one.
 *      `createGlobalDraft: true` materializes a local global draft only after the session's
 *      drive and wallet checks. Its selected source is part of the insert, and empty drafts
 *      remain outside the message-based history listing.
 *
 * Viewing never creates a chat. It may create the Home of someone who has none, where their new
 * chat will spend.
 *
 * The drive is the conversation's own (a drive or page conversation). A GLOBAL conversation has
 * none, so `?driveId=` names the drive the person is choosing for; it only lists options (which
 * the permissions module opens) and is ignored for any other conversation type.
 * GET also answers someone the conversation is shared with: what THEIR next message would spend,
 *      with `canChoose: false` and never the owner's stored choice.
 * PUT only for the caller's own conversation. Any other conversation is 404. PUT is session only: an MCP/CLI
 * token is refused by name (`mcp_token_cannot_change_spend_source`, [D-OW-26]) — a source
 * change moves no money itself but redirects every later call's spend.
 */

type RouteContext = { params: Promise<{ conversationId: string }> };

const schema = z.object({ walletId: z.string().min(1).max(64).nullable(), createGlobalDraft: z.literal(true).optional() }).strict();

const globalDriveIdOf = (request: Request): string | null => {
  const value = new URL(request.url).searchParams.get('driveId');
  return value && value.length <= 64 ? value : null;
};

/** The page a draft with no row yet belongs on, with its drive; null for a chat on no page, or one that has a row. Throws when the drive is not found: the one in view could be the wrong one. */
async function pageOfNewDraft(userId: string, conversationId: string): Promise<{ id: string; driveId: string } | null> {
  if (!isNewConversationId(conversationId) || (await conversationRepository.getConversation(conversationId))) return null;
  const id = await pageForNewAssistantChat(userId, 'wallet-choice');
  if (id === null) return null;
  const driveId = await findOwnImagoHomeDriveId(userId, id);
  if (driveId === null) throw new NewChatPlaceUnavailableError();
  return { id, driveId };
}

export async function GET(request: Request, context: RouteContext) {
  const { conversationId } = await context.params;
  const auth = await authenticateRequestWithOptions(request, WALLET_READ_AUTH);
  if (isAuthError(auth)) return auth.error;
  const scopeError = refuseScopedTokenForAccountRead(auth);
  if (scopeError) return scopeError;
  try {
    const result = await getConversationSpend(actorFromAuth(auth), conversationId, globalDriveIdOf(request));
    if (!result.ok) {
      // A new chat is not saved yet. Where it will spend is the server's to say; without an answer, it is the drive in view.
      // An id with a row, another person's chat, is not a new one, as the PUT below has it.
      const isNew = result.status === 404 && isNewConversationId(conversationId) && !(await conversationRepository.getConversation(conversationId));
      const newChatDriveId = isNew ? await driveForNewAssistantChat(auth.userId) : null;
      if (newChatDriveId === null) return walletErrorResponse(result);
      return NextResponse.json({ error: result.message, code: result.code, newChatDriveId }, { status: 404 });
    }
    auditRequest(request, {
      eventType: 'data.read',
      userId: auth.userId,
      resourceType: 'conversation_spend_source',
      resourceId: conversationId,
      details: { operation: 'read_conversation_spend_source' },
    });
    const { ok: _ok, ...body } = result;
    return NextResponse.json(body);
  } catch (error) {
    loggers.api.error('Error reading the conversation spend source:', error as Error);
    return NextResponse.json({ error: 'Failed to read the spend source', code: 'internal_error' }, { status: 500 });
  }
}

export async function PUT(request: Request, context: RouteContext) {
  const { conversationId } = await context.params;
  const auth = await authenticateRequestWithOptions(request, WALLET_WRITE_AUTH);
  if (isAuthError(auth)) return auth.error;
  const parsed = await safeParseBody(request, schema);
  if (!parsed.success) return parsed.response;
  try {
    const credential = walletCredentialOf(auth);
    const driveId = globalDriveIdOf(request);
    let created = false;
    // A draft already made on the person's Imago page is a chat like any other, whose own drive the choice is checked in.
    if (parsed.data.createGlobalDraft && !(await ownImagoPageOf(auth.userId, conversationId))) {
      // Drafts stay local while viewed. Only an explicit session choice may
      // create one, after validating its source; the insert carries the choice
      // atomically so the new row is never published with an intermediate default source.
      const refusal = credentialRefusalFor(credential, 'set_conversation_source');
      if (refusal) return walletErrorResponse({ ok: false, status: 403, ...refusal });
      // A chat on a page spends in that page's drive, so its source is chosen from that drive's wallets.
      const page = await pageOfNewDraft(auth.userId, conversationId);
      const spendDriveId = page?.driveId ?? driveId;
      if (!spendDriveId) return walletErrorResponse({ ok: false, status: 400, code: 'invalid_request', message: 'A draft source choice requires a drive context' });
      const preview = await getDriveSpend(actorFromAuth(auth), spendDriveId);
      if (!preview.ok) return walletErrorResponse(preview);
      if (parsed.data.walletId !== null && !preview.options.some((option) => option.walletId === parsed.data.walletId)) {
        return walletErrorResponse({ ok: false, status: 400, code: 'wallet_not_available', message: 'That wallet is not one you can spend from in this conversation' });
      }
      if (page) {
        created = (await conversationRepository.createConversation(conversationId, auth.userId, page.id, { initialChosenWalletId: parsed.data.walletId })) === 'created';
        // The id was taken in between, or has another person's messages under it.
        if (!created && !(await conversationRepository.getConversation(conversationId))?.isActive) throw new ConversationOwnershipError();
      } else {
        try {
          created = (await resolveOrCreateConversation(auth.userId, conversationId, undefined, { initialChosenWalletId: parsed.data.walletId })).isNew;
        } catch (error) {
          countNotCreated('wallet-choice', callerOf(request));
          throw error;
        }
        if (created) countCreated('wallet-choice', callerOf(request));
      }
    }
    const result = created
      ? await getConversationSpend(actorFromAuth(auth), conversationId, driveId)
      : await setConversationSpend(actorFromAuth(auth), conversationId, parsed.data.walletId, credential, driveId);
    if (!result.ok) return walletErrorResponse(result);
    auditRequest(request, {
      eventType: 'data.write',
      userId: auth.userId,
      resourceType: 'conversation_spend_source',
      resourceId: conversationId,
      details: { operation: 'set_conversation_spend_source', walletId: parsed.data.walletId },
    });
    const { ok: _ok, ...body } = result;
    return NextResponse.json(body);
  } catch (error) {
    if (error instanceof ConversationOwnershipError || error instanceof ConversationHistoryDeletedError) {
      return walletErrorResponse({ ok: false, status: 404, code: 'not_found', message: 'Conversation not found' });
    }
    if (error instanceof NewChatPlaceUnavailableError) {
      return NextResponse.json({ error: error.message, code: 'new_chat_unavailable' }, { status: 503 });
    }
    loggers.api.error('Error setting the conversation spend source:', error as Error);
    return NextResponse.json({ error: 'Failed to set the spend source', code: 'internal_error' }, { status: 500 });
  }
}
