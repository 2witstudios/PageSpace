import { db } from '@pagespace/db/db'
import { and, desc, eq, inArray } from '@pagespace/db/operators'
import { pages } from '@pagespace/db/schema/core'
import { modelContextUserLabel } from '@pagespace/lib/auth/agent/display-name'
import { channelMessages } from '@pagespace/db/schema/chat';
import { findOwnImagoHomeDriveId } from '@/lib/ai/core/imago-agent-context';
import { imagoChatsClosedTo } from '@/lib/ai/core/imago-chat-access';
import { canActorEditPage, canActorConsultAgent } from '@/lib/ai/tools/actor-permissions'
import { loggers } from '@pagespace/lib/logging/logger-config';
import { channelMessageRepository } from '@pagespace/lib/services/channel-message-repository';
import { createSignedBroadcastHeaders } from '@pagespace/lib/auth/broadcast-auth';
import {
  broadcastInboxEvent,
  broadcastThreadReplyCountUpdated,
} from '@/lib/websocket/socket-utils';
import { notifyMentionedUsers } from '@/lib/channels/notify-mentioned-users';
import { acquireMentionCreditHold } from '@/lib/channels/mention-credit-gate';
import { processMentionsInMessage } from '@/lib/ai/core/mention-processor';
import {
  commandExecutionDataFromPlan,
  isSoloBuiltinCommandIgnoringMentions,
  type CommandExecutionData,
} from '@/lib/ai/core/command-processor';
import { planCommandExecutions } from '@/lib/ai/core/command-resolver';
import { gateCommandPlansForAgent } from '@/lib/ai/core/agent-skill-gate';
import { agentRunSkillSettings } from '@/lib/commands/agent-skill-settings-loader';
import { agentSkillSettings, type AgentSkillSettings } from '@pagespace/lib/commands/skill-access';
import { commandsForModel } from '@/lib/ai/core/command-model-policy';
import { agentRunModel, toolModelContext, type AgentRunModel } from '@/lib/ai/core/tool-model-context';
import { loadHelpAnswerText } from '@/lib/commands/help-answer';
import { buildThreadPreview } from '@pagespace/lib/services/preview';
import { decryptField } from '@pagespace/lib/encryption/field-crypto';
import type { ToolExecutionContext } from '@/lib/ai/core/types';
import { hasVisionCapability } from '@/lib/ai/core/model-capabilities';
import { DEFAULT_MODEL } from '@/lib/ai/core/ai-providers-config';
import { files, type AttachmentMeta } from '@pagespace/db/schema/storage';
import type { ChannelMessageAiMeta } from '@pagespace/db/schema/chat';
import { canUserAccessFile } from '@pagespace/lib/permissions/file-access';
import { findBlockedHashes } from '@pagespace/lib/content-safety/blocklist';
import { generatePresignedUrl, getPresignedUrlTtl, toContentHash } from '@/lib/presigned-url';
import { isAllowedImageType } from '@/lib/validation/image-validation';
import {
  buildRecentImageFileParts,
  MAX_RECENT_IMAGE_ATTACHMENTS,
  MAX_RECENT_IMAGE_ATTACHMENT_SIZE_BYTES,
  type ImageFilePart,
  type RecentImageFileCandidate,
} from '@/lib/channels/build-recent-image-file-parts';
import { getDrivePolicies } from '@pagespace/lib/organizations/policy-reader';
import { agentsAutonomousDecision } from '@pagespace/lib/organizations/org-action-decisions';
import { agentsInTrashedDrives, findDriveTrashedReason } from '@pagespace/lib/services/trashed-drive-workflows';
import type { AccessActor } from '@pagespace/lib/permissions/access-actor';
import { canAccessConversation } from '@pagespace/lib/permissions/conversation-access';
import { conversationRepository } from '@/lib/repositories/conversation-repository';
import { createId } from '@paralleldrive/cuid2';

const channelMentionLogger = loggers.ai.child({ module: 'channel-agent-mentions' });

const CONTEXT_MESSAGE_LIMIT = 12;
const MESSAGE_SNIPPET_LIMIT = 320;
const TRANSCRIPT_CHAR_LIMIT = 5000;

export interface MentionedAgent {
  id: string;
  title: string;
  enabledTools: string[] | null;
  /** The agent's stored skill settings. What a chip in the mention answers to also depends on the sender (agentRunSkillSettings). */
  skills: AgentSkillSettings;
  /** Whether this agent's configured model (falling back to DEFAULT_MODEL) supports vision. */
  hasVision: boolean;
  /** POL-8: the provider and model this agent's reply will run (its configured pair, else the default). */
  runModel: AgentRunModel;
  /** The drive the agent page lives in (its content reaches the model): part of the BYOK key decision. */
  driveId?: string | null;
}

export interface RecentChannelMessage {
  content: string;
  createdAt: Date;
  /** `accountType` marks a self-named AI agent account in the transcript (Phase 2b). */
  user: { name: string | null; accountType?: 'human' | 'agent' | null } | null;
  aiMeta: ChannelMessageAiMeta | null;
  fileId: string | null;
  attachmentMeta: AttachmentMeta | null;
  /** Present since messages gained real attachment rows; ordered by position. */
  attachments?: Array<{
    fileId: string | null;
    attachmentMeta: AttachmentMeta | null;
    position: number;
  }>;
}

export interface TriggerMentionedAgentResponsesParams {
  /**
   * The person who posted the mention, as the credential of the request that posted it (D-OW-62): the mentioner gate,
   * the reply's tools, attachments and commands all run under it, so an org's sign-in policy applies to a mention
   * exactly as to that request. Never an automation.
   */
  sender: AccessActor;
  /**
   * Whether the sender's credential is limited to some drives. Such a credential does not reach the chats of a
   * built-in Imago page (`imago-chat-access.ts`), so a mention of one gets no reply.
   */
  senderLimitedToDrives?: boolean;
  channelId: string;
  channelTitle: string;
  channelType?: string;
  sourceMessageId: string;
  content: string;
  /**
   * When the originating message is itself a thread reply, the agent's reply
   * MUST land in the same thread, not at the top level. The route forwards
   * the thread root id here; absent (or empty) means the original was top-level
   * and the agent should reply at the top level (existing behavior).
   */
  parentId?: string;
  driveId?: string | null;
  driveName?: string | null;
  driveSlug?: string | null;
}

interface AskAgentResult {
  success?: boolean;
  response?: string;
  error?: string;
}

// Recognizes the AskAgentResult contract — a non-null object that has at least
// one of the three declared keys. Each key's value is checked against its
// declared primitive type ONLY when the value is not `undefined`; an explicit
// `undefined` value (with the key present) is treated the same as the key
// being absent, matching the optional `?` semantics of the interface. The
// downstream `!success || !response` gate handles the shape-valid-but-empty
// case (e.g. `{ success: true }` with no response); this predicate's job is
// solely to reject foreign shapes the cast would have accepted blindly.
export function isAskAgentResult(value: unknown): value is AskAgentResult {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.success !== undefined && typeof candidate.success !== 'boolean') {
    return false;
  }
  if (candidate.response !== undefined && typeof candidate.response !== 'string') {
    return false;
  }
  if (candidate.error !== undefined && typeof candidate.error !== 'string') {
    return false;
  }
  return 'success' in candidate || 'response' in candidate || 'error' in candidate;
}

function convertMentionsToDisplayText(content: string): string {
  return content.replace(
    /@\[([^\]]{1,500})\]\(([^:)]{1,200}):([^)]{1,200})\)/g,
    (_match, label: string) => `@${label}`
  );
}

function toSingleLine(text: string, limit: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit)}...`;
}

function buildChannelTranscript(
  messages: Array<{
    content: string;
    createdAt: Date;
    user: { name: string | null; accountType?: 'human' | 'agent' | null } | null;
    aiMeta: { senderName: string } | null;
  }>
): string {
  if (messages.length === 0) {
    return 'No prior channel messages.';
  }

  const lines = messages.map((message) => {
    // An agent ACCOUNT chose its own name: labelled and quoted as data (Phase 2b).
    const senderName = message.aiMeta?.senderName
      || modelContextUserLabel({ name: message.user?.name, accountType: message.user?.accountType });
    const timestamp = message.createdAt.toISOString();
    const displayContent = toSingleLine(
      convertMentionsToDisplayText(message.content || ''),
      MESSAGE_SNIPPET_LIMIT
    );
    return `- [${timestamp}] ${senderName}: ${displayContent}`;
  });

  const transcript = lines.join('\n');
  if (transcript.length <= TRANSCRIPT_CHAR_LIMIT) {
    return transcript;
  }

  return `${transcript.slice(0, TRANSCRIPT_CHAR_LIMIT)}\n...`;
}

function buildLocationContext(params: TriggerMentionedAgentResponsesParams): ToolExecutionContext['locationContext'] {
  return {
    currentPage: {
      id: params.channelId,
      title: params.channelTitle,
      type: params.channelType || 'CHANNEL',
      path: `/channel/${params.channelId}`,
    },
    currentDrive: params.driveId
      ? {
          id: params.driveId,
          name: params.driveName || 'Unknown Drive',
          slug: params.driveSlug || params.driveId,
        }
      : undefined,
  };
}

export async function resolveMentionedAgents(content: string): Promise<MentionedAgent[]> {
  const processed = processMentionsInMessage(content);
  if (processed.mentions.length === 0) {
    return [];
  }

  const mentionOrder: string[] = [];
  const seen = new Set<string>();
  for (const mention of processed.mentions) {
    if (!seen.has(mention.id)) {
      seen.add(mention.id);
      mentionOrder.push(mention.id);
    }
  }

  if (mentionOrder.length === 0) {
    return [];
  }

  // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
  const pagesById = await db.query.pages.findMany({
    where: and(
      inArray(pages.id, mentionOrder),
      eq(pages.type, 'AI_CHAT'),
      eq(pages.isTrashed, false)
    ),
    columns: {
      id: true,
      title: true,
      enabledTools: true,
      enabledSkills: true,
      pinnedSkills: true,
      aiProvider: true,
      aiModel: true,
      driveId: true,
    },
  });

  if (pagesById.length === 0) {
    return [];
  }

  const pageLookup = new Map(pagesById.map((page) => [page.id, page]));
  const inTrashedDrives = await agentsInTrashedDrives(pagesById.map(({ id }) => id));
  const orderedAgents: MentionedAgent[] = [];

  for (const pageId of mentionOrder) {
    const page = pageLookup.get(pageId);
    if (!page || inTrashedDrives.has(page.id)) {
      continue;
    }
    orderedAgents.push({
      id: page.id,
      title: page.title || 'Agent',
      enabledTools: Array.isArray(page.enabledTools) ? page.enabledTools : null,
      skills: agentSkillSettings(page),
      hasVision: hasVisionCapability(page.aiModel || DEFAULT_MODEL),
      runModel: agentRunModel(page),
      driveId: page.driveId ?? null,
    });
  }

  return orderedAgents;
}

export async function fetchRecentChannelMessages(channelId: string): Promise<RecentChannelMessage[]> {
  return db.query.channelMessages.findMany({
    where: and(eq(channelMessages.pageId, channelId), eq(channelMessages.isActive, true)),
    columns: {
      content: true,
      createdAt: true,
      aiMeta: true,
      fileId: true,
      attachmentMeta: true,
    },
    with: {
      user: {
        columns: {
          name: true,
          accountType: true,
        },
      },
      attachments: {
        columns: { fileId: true, attachmentMeta: true, position: true },
      },
    },
    orderBy: [desc(channelMessages.createdAt)],
    limit: CONTEXT_MESSAGE_LIMIT,
  });
}

/**
 * Resolve recent channel image attachments into presigned, access-checked
 * file parts for ask_agent. Skips the S3/DB round-trips entirely when no
 * eligible agent can view images (nothing would ever consume the result).
 *
 * Everything security-relevant — storage key, mime type, size, and the drive
 * used for the access check — comes from the `files` row, never from the
 * message's `attachmentMeta` (client-supplied at message-POST time, so a
 * crafted message could otherwise pair an accessible fileId with a forged
 * contentHash and mint a presigned URL for an arbitrary object).
 * `attachmentMeta` is used only for the display filename.
 */
async function resolveImageAttachmentsForContext(
  actor: AccessActor,
  contextMessages: RecentChannelMessage[]
): Promise<ImageFilePart[]> {
  // Dedup by fileId, keeping each file's MOST RECENT mention: re-sharing the
  // same screenshot across several of the last 12 messages must not both
  // (a) redo the access-check/presign per repeat, and (b) crowd out distinct
  // older images from the eventual 5-slot cap with copies of one image.
  // Map.delete+set (rather than a plain overwrite) moves the re-seen key to
  // the end of iteration order, so final ordering reflects last-seen position.
  //
  // `contextMessages` arrives OLDEST-FIRST: `fetchRecentChannelMessages` orders
  // newest-first (it takes the newest CONTEXT_MESSAGE_LIMIT rows) and the sole
  // caller reverses it before passing it here, because the transcript reads in
  // reading order. Everything below depends on that: `buildRecentImageFileParts`
  // keeps the LAST `maxCount` candidates, so oldest-first is what makes the cap
  // keep the newest images and the dedupe keep each file's latest mention. Do
  // not "fix" this by reversing again — that inverts both.
  const latestByFileId = new Map<string, RecentChannelMessage & { fileId: string }>();
  for (const message of contextMessages) {
    // Read every attachment on the message, not just the first. A message can
    // now carry a whole batch of photos, and an agent mentioned on one should
    // see all of them. Falls back to the legacy column for rows written before
    // messages had attachment rows.
    //
    // Capped per message at the same number of slots the final selection has,
    // taking the first few in the sender's own order. One message cannot then
    // contribute more than the whole budget, and which few it contributes
    // reads the way the batch reads. The final selection keeps the LAST
    // candidates, so the newest messages win the cap — a ten-photo message
    // posted just now can fill all five slots, and an older one cannot evict
    // what came after it.
    const messageAttachments =
      message.attachments && message.attachments.length > 0
        ? [...message.attachments]
            .sort((a, b) => a.position - b.position)
            .slice(0, MAX_RECENT_IMAGE_ATTACHMENTS)
            .map((attachment) => ({
              fileId: attachment.fileId,
              attachmentMeta: attachment.attachmentMeta,
            }))
        : [{ fileId: message.fileId, attachmentMeta: message.attachmentMeta }];

    for (const attachment of messageAttachments) {
      if (!attachment.fileId) continue;
      latestByFileId.delete(attachment.fileId);
      latestByFileId.set(attachment.fileId, {
        ...message,
        fileId: attachment.fileId,
        attachmentMeta: attachment.attachmentMeta,
      });
    }
  }

  if (latestByFileId.size === 0) {
    return [];
  }

  // eslint-disable-next-line no-restricted-syntax -- pre-existing unbounded findMany, not fixed by Phase 8 (PageSpace epic j44e35jwzlhr54fbmruk3k4i follow-up)
  const fileRows = await db.query.files.findMany({
    where: inArray(files.id, [...latestByFileId.keys()]),
    columns: { id: true, driveId: true, sizeBytes: true, mimeType: true, storagePath: true },
  });
  const filesById = new Map(fileRows.map((file) => [file.id, file]));
  // One blocklist query for the whole batch. A taken-down attachment is treated
  // like one the agent cannot access: no URL is signed for it, so the model
  // never receives the bytes or a dead link.
  const removedHashes = await findBlockedHashes(
    fileRows.flatMap((file) => (file.storagePath ? [toContentHash(file.storagePath)] : [])),
  );

  const candidates: RecentImageFileCandidate[] = await Promise.all(
    [...latestByFileId.values()].map(async (message) => {
      const file = filesById.get(message.fileId);
      const filename = message.attachmentMeta?.originalName || 'attachment';

      // Missing row, a non-image mime type, an oversized file, or a stub row
      // with no blob ever persisted (storagePath null — see reap-orphaned-files)
      // can never become a valid file part, so skip the per-file
      // access-check/signing work up front rather than signing a dead URL.
      if (
        !file ||
        !file.storagePath ||
        !file.mimeType ||
        !isAllowedImageType(file.mimeType) ||
        file.sizeBytes > MAX_RECENT_IMAGE_ATTACHMENT_SIZE_BYTES
      ) {
        return {
          fileId: message.fileId,
          url: '',
          mimeType: file?.mimeType ?? null,
          filename,
          sizeBytes: file?.sizeBytes ?? 0,
          accessible: false,
        };
      }

      const accessible =
        !removedHashes.has(toContentHash(file.storagePath)) && (await canUserAccessFile(actor, file.id, file.driveId));
      const url = accessible
        ? await generatePresignedUrl(
            toContentHash(file.storagePath),
            'original',
            getPresignedUrlTtl(file.mimeType),
            undefined,
            file.mimeType
          )
        : '';

      return {
        fileId: file.id,
        url,
        mimeType: file.mimeType,
        filename,
        sizeBytes: file.sizeBytes,
        accessible,
      };
    })
  );

  return buildRecentImageFileParts(candidates);
}

/**
 * Whether the agent's saved tool allowlist lets it talk in channels.
 *
 * Same semantics as `filterToolsForAgentAllowlist` (tool-filtering.ts):
 * `null` is an unconfigured agent with NO restriction — the default every
 * creation path writes — so a member agent replies to mentions out of the
 * box; `[]` blocks every tool, and an explicit list must name
 * `send_channel_message`. Treating null as "not enabled" here meant a
 * freshly created agent could never answer a mention.
 *
 * Not asked of the sender's own Imago: that list is not its owner's setting for
 * chats with it (`builtin-agents.ts`), and the one it is created with leaves the tool out.
 */
function canAgentSendChannelMessages(enabledTools: string[] | null): boolean {
  if (enabledTools === null) return true;
  return enabledTools.includes('send_channel_message');
}

const isOwnImago = async (sender: AccessActor, agentId: string): Promise<boolean> =>
  (await findOwnImagoHomeDriveId(sender.userId, agentId)) !== null;

/**
 * The execution context the mentioner's consult runs under — a plain user
 * context (no agent chatSource: the human asks, the agent answers), located
 * in the channel's drive. It is passed to BOTH the preliminary
 * canActorConsultAgent gate and executeAskAgent, whose own gate is the same
 * function, so the two can never disagree about a guest agent.
 */
function buildMentionerContext(
  params: TriggerMentionedAgentResponsesParams,
  conversationId: string,
  locationContext: ToolExecutionContext['locationContext'],
  creditSpend?: ToolExecutionContext['creditSpend'],
  gatedKeySource?: ToolExecutionContext['gatedKeySource'],
): ToolExecutionContext {
  return {
    userId: params.sender.userId,
    accessActor: mentionActor(params),
    conversationId,
    locationContext,
    requestOrigin: 'user',
    agentCallDepth: 0,
    ...(creditSpend ? { creditSpend } : {}),
    // BYOK (ADR 0009): the key the reply's gate decided (and judged its command pages for); ask_agent keeps it.
    ...(gatedKeySource ? { gatedKeySource } : {}),
  } as ToolExecutionContext;
}

/**
 * The execution context the agent's own reply is authorized under — the same
 * shape the top-level send passes to `send_channel_message`, so asking
 * `canActorEditPage` with it up front answers exactly the question that tool
 * would otherwise answer after the model call has already been paid for.
 * The thread branch inserts through the repository directly and had no gate
 * at all; both branches now share this one.
 */
function buildAgentActorContext(
  params: TriggerMentionedAgentResponsesParams,
  agent: MentionedAgent,
  conversationId: string,
  locationContext: ToolExecutionContext['locationContext'],
  commandExecution?: CommandExecutionData[],
): ToolExecutionContext {
  return {
    userId: params.sender.userId,
    accessActor: mentionActor(params),
    conversationId,
    locationContext,
    requestOrigin: 'agent',
    chatSource: {
      type: 'page',
      agentPageId: agent.id,
      agentTitle: agent.title,
    },
    ...(commandExecution && { commandExecution }),
  } as ToolExecutionContext;
}

/** The actor a mention reply runs as: the sender's credential from the request that posted the mention (D-OW-62). */
function mentionActor(params: Pick<TriggerMentionedAgentResponsesParams, 'sender'>): AccessActor {
  return params.sender;
}

/** How many of a sender's own mention conversations to look through before starting an unlinked one. */
const MAX_OWN_MENTION_CONVERSATIONS = 50;

/**
 * The conversation a sender's mentions of `agentId` in this channel continue. Each sender has their own, so only an
 * active one that belongs to the sender is used: the channel's older single conversation for the person who owns it,
 * else the sender's per-person one. Ids are numbered (`…:user:<id>`, then `:2`, `:3`), so when one was deleted, or is
 * somebody else's, the next free one is used and later mentions, two at the same moment included, find it again.
 * When the sender's own can't be opened (the agent's organization refuses this sign-in), the reply starts a new one.
 * `startsChat`: no such chat yet. Nothing is stored here; the reply creates it, so a mention that gets none leaves none.
 */
async function mentionConversationFor(sender: AccessActor, channelId: string, agentId: string): Promise<{ id: string; startsChat: boolean }> {
  const channelConversationId = `channel:${channelId}:agent:${agentId}`;
  const ownId = `${channelConversationId}:user:${sender.userId}`;
  const ownIds = Array.from({ length: MAX_OWN_MENTION_CONVERSATIONS }, (_, i) => (i === 0 ? ownId : `${ownId}:${i + 1}`));
  const candidateIds = [channelConversationId, ...ownIds];
  const existing = new Map((await conversationRepository.getConversations(candidateIds)).map((row) => [row.id, row]));
  const current = candidateIds.map((id) => existing.get(id)).find((row) => row?.isActive && row.userId === sender.userId);
  if (current && await canAccessConversation(sender, current)) return { id: current.id, startsChat: false };
  const freeId = current ? undefined : ownIds.find((id) => !existing.has(id));
  return { id: freeId ?? createId(), startsChat: true };
}

/**
 * Post an agent's reply into a thread.
 *
 * Mirrors the thread-reply path in the channel POST route: insert via the
 * transactional helper, broadcast `new_message` to the channel room (so the
 * panel renders it), bump the parent footer via `thread_reply_count_updated`,
 * and fan out `thread_updated` to followers (excluding the userId, which is
 * the human who triggered the agent — they do not need a self-bump).
 *
 * Failures are logged and swallowed so a stalled realtime sidecar does not
 * abort the originating user-facing request.
 */
async function postAgentThreadReply(input: {
  userId: string;
  channelId: string;
  content: string;
  parentId: string;
  agent: MentionedAgent;
  commandExecution?: CommandExecutionData[];
  driveId?: string | null;
}): Promise<void> {
  const result = await channelMessageRepository.insertChannelThreadReply({
    parentId: input.parentId,
    pageId: input.channelId,
    userId: input.userId,
    content: input.content,
    attachments: [],
    aiMeta: {
      senderType: 'agent',
      senderName: input.agent.title,
      agentPageId: input.agent.id,
      ...(input.commandExecution && { commandExecution: input.commandExecution }),
    },
  });

  if (result.kind !== 'ok') {
    channelMentionLogger.warn('Agent thread reply rejected by repository', {
      channelId: input.channelId,
      parentId: input.parentId,
      kind: result.kind,
    });
    return;
  }

  const replyWithRelations = await channelMessageRepository.loadChannelMessageWithRelations(
    result.reply.id
  );

  if (process.env.INTERNAL_REALTIME_URL && replyWithRelations) {
    try {
      const requestBody = JSON.stringify({
        channelId: input.channelId,
        event: 'new_message',
        payload: replyWithRelations,
      });
      await fetch(`${process.env.INTERNAL_REALTIME_URL}/api/broadcast`, {
        method: 'POST',
        headers: createSignedBroadcastHeaders(requestBody),
        body: requestBody,
        signal: AbortSignal.timeout(5000),
      });
    } catch (error) {
      channelMentionLogger.error(
        'Failed to broadcast agent thread reply',
        error instanceof Error ? error : undefined,
        { channelId: input.channelId, parentId: input.parentId }
      );
    }
  }

  await broadcastThreadReplyCountUpdated(input.channelId, {
    rootId: result.rootId,
    replyCount: result.replyCount,
    lastReplyAt: result.lastReplyAt.toISOString(),
  });

  try {
    const followers = await channelMessageRepository.listChannelThreadFollowers(result.rootId);
    const replyPreview = buildThreadPreview(input.content);
    await Promise.all(
      followers
        .filter((followerId: string) => followerId !== input.userId)
        .map((followerId: string) =>
          broadcastInboxEvent(followerId, {
            operation: 'thread_updated',
            type: 'channel',
            id: input.channelId,
            rootMessageId: result.rootId,
            lastReplyAt: result.lastReplyAt.toISOString(),
            lastReplyPreview: replyPreview,
            lastReplySender: { id: input.userId, name: input.agent.title },
          })
        )
    );
  } catch (error) {
    channelMentionLogger.error(
      'Failed to fan out thread_updated for agent thread reply',
      error instanceof Error ? error : undefined,
      { channelId: input.channelId, parentId: input.parentId }
    );
  }

  // Fire-and-forget mention notifications for the agent's reply content
  if (input.driveId) {
    void notifyMentionedUsers({
      content: input.content,
      pageId: input.channelId,
      driveId: input.driveId,
      triggeredByUserId: input.userId,
      mentionerNameOverride: input.agent.title,
    });
  }
}

export async function triggerMentionedAgentResponses(
  params: TriggerMentionedAgentResponsesParams
): Promise<void> {
  try {
    if (!params.content || !params.content.trim()) {
      return;
    }

    // executeAskAgent is the KEPT internal invoke-an-agent engine — the
    // ask_agent TOOL surface died with the session-family rebuild (spawn/send
    // with wait absorbed it), but a mention reply is exactly this inline,
    // ephemeral consult.
    const [{ executeAskAgent }, { channelTools }] = await Promise.all([
      import('@/lib/ai/tools/agent-communication-tools'),
      import('@/lib/ai/tools/channel-tools'),
    ]);

    const askAgentExecute = executeAskAgent;
    const sendChannelExecute = channelTools.send_channel_message.execute;

    if (!sendChannelExecute) {
      channelMentionLogger.warn('Agent mention responder tools are unavailable');
      return;
    }

    const mentionedAgents = await resolveMentionedAgents(params.content);
    if (mentionedAgents.length === 0) {
      return;
    }

    // Nothing answers in a drive that is in the trash, from whichever drive the agent is.
    if (params.driveId && (await findDriveTrashedReason(params.driveId))) {
      return;
    }

    // POL-9: an agent that answers a mention replies on its own. An org that turned autonomous runs off gets no reply,
    // checked here before any eligibility query, credit hold or model call; read now, every mention, no cache.
    const autonomy = agentsAutonomousDecision(params.driveId ? ((await getDrivePolicies(params.driveId))?.policies ?? null) : null);
    if (!autonomy.ok) {
      channelMentionLogger.info('Agent mention reply skipped by org policy', { channelId: params.channelId, driveId: params.driveId, policy: autonomy.policy });
      return;
    }

    const locationContext = buildLocationContext(params);

    // Three gates, cheapest first, all before any model call: the agent's
    // allowlist lets it talk in channels; the mentioner may consult it (the
    // same rule executeAskAgent applies — view its page, or it is a guest agent
    // of the channel's drive); and it can actually post in THIS channel as
    // itself (a plain MEMBER agent can, in a non-private channel — the same
    // rule as a member user).
    const eligibleAgentChecks = await Promise.all(
      mentionedAgents.map(async (agent) => {
        if (!canAgentSendChannelMessages(agent.enabledTools) && !(await isOwnImago(params.sender, agent.id))) return { agent, eligible: false };
        if (await imagoChatsClosedTo(params.senderLimitedToDrives === true, agent.id)) return { agent, eligible: false };
        const { id: conversationId, startsChat } = await mentionConversationFor(mentionActor(params), params.channelId, agent.id);
        const mentionerContext = buildMentionerContext(params, conversationId, locationContext);
        if (!(await canActorConsultAgent(mentionerContext, agent.id, params.driveId ?? null))) {
          return { agent, eligible: false };
        }
        const actorContext = buildAgentActorContext(params, agent, conversationId, locationContext);
        return { agent, conversationId, startsChat, eligible: await canActorEditPage(actorContext, params.channelId, { startsChat }) };
      })
    );

    const eligibleAgents = eligibleAgentChecks.flatMap(({ agent, conversationId, startsChat, eligible }) =>
      eligible && conversationId ? [{ ...agent, mentionConversationId: conversationId, startsChat }] : []);

    if (eligibleAgents.length === 0) {
      return;
    }

    // A mention whose content is nothing but the /help chip (plus the
    // @mention(s) that got it here at all — reaching this function already
    // required at least one, see resolveMentionedAgents above, so the
    // strict isSoloBuiltinCommand could never be satisfied here) answers
    // directly from code for every eligible agent, below. Computed early
    // (pure, no I/O) so everything below that exists only to build an
    // askAgentExecute call — the channel transcript fetch/decrypt, image
    // attachment resolution, command resolution's dynamic section — can
    // skip entirely for this case; none of it is read on the solo-help path.
    const isSoloHelpMention = isSoloBuiltinCommandIgnoringMentions(params.content, 'help');

    let transcript = '';
    let question = '';
    let imageAttachments: ImageFilePart[] = [];
    if (!isSoloHelpMention) {
      const recentMessages = await fetchRecentChannelMessages(params.channelId);

      // Decrypt PII at the edge (GDPR #965) so the agent transcript shows plaintext
      // sender names (legacy plaintext passes through unchanged).
      const contextMessages = await Promise.all(
        [...recentMessages].reverse().map(async (m) => ({
          ...m,
          user: m.user ? { ...m.user, name: await decryptField(m.user.name) } : null,
        })),
      );
      transcript = buildChannelTranscript(contextMessages);
      question = toSingleLine(convertMentionsToDisplayText(params.content), MESSAGE_SNIPPET_LIMIT);

      // Only worth resolving presigned URLs/access checks when at least one
      // eligible agent can actually view images. Resolution failure (S3
      // misconfigured, transient DB error) must degrade to text-only, not
      // abort every mentioned agent's reply — this call sits ahead of the
      // per-agent try/catch below, so an uncaught throw here would propagate
      // to the function-level catch and silence the whole mention entirely.
      if (eligibleAgents.some((agent) => agent.hasVision)) {
        try {
          imageAttachments = await resolveImageAttachmentsForContext(mentionActor(params), contextMessages);
        } catch (error) {
          channelMentionLogger.error(
            'Failed to resolve recent channel image attachments; continuing with text-only replies',
            error instanceof Error ? error : undefined,
            { channelId: params.channelId, sourceMessageId: params.sourceMessageId }
          );
        }
      }
    }

    // Universal Commands (UX spec §6): a chip is inert in a plain channel
    // message, but every command chip executes — with the SENDER's
    // permissions — when this message triggers an agent response.
    // Resolution degrades, never fails; a skipped command becomes a
    // one-line notice. Both the prompt injection and the persisted
    // execution-feedback pill carry every resolved command, in order.
    //
    // Skipped entirely for a solo /help mention: planCommandExecutions would
    // resolve /help's dynamic section (a DB read building the model-facing
    // command list) only for commandContext, which this path never sends to
    // a model — and the "used" pill it would also produce is exactly
    // {label:'help', status:'used'} either way, since a builtin has no entry
    // page for commandExecutionDataFromPlan to read.
    const commandPlans = isSoloHelpMention
      ? []
      : await planCommandExecutions(params.content, mentionActor(params), {
          driveId: params.driveId ?? null,
        });

    // isSoloHelpMention computed above (before command resolution). The
    // answer itself is sender-scoped (the human's command list), not
    // agent-scoped, so it's identical regardless of which agent replies —
    // this skips askAgentExecute/generateText entirely for every one.
    for (const agent of eligibleAgents) {
      try {
        const { mentionConversationId } = agent;
        let commandExecution: CommandExecutionData[] | undefined = isSoloHelpMention
          ? [{ label: 'help', status: 'used' as const }]
          : undefined;

        let replyContent: string;
        if (isSoloHelpMention) {
          // No consult runs here to start the chat, and Imago can only post from one.
          if (agent.startsChat && (await isOwnImago(params.sender, agent.id))) {
            await conversationRepository.createConversation(mentionConversationId, params.sender.userId, agent.id);
          }
          replyContent = await loadHelpAnswerText(mentionActor(params), params.driveId ?? null);
        } else {
          // SPEND-6: the reply spends the channel's drive wallet or is skipped — never the
          // sender's credits — gated before the model call and settled on that wallet.
          // BYOK (ADR 0009): on the sender's own OpenRouter key (a drive the sender owns, no org) the reply
          // reserves nothing.
          const hold = await acquireMentionCreditHold({
            userId: params.sender.userId,
            driveId: params.driveId,
            keyScope: { provider: agent.runModel.provider, agentId: agent.id, agentDriveId: agent.driveId ?? null, conversationId: mentionConversationId },
          });
          if (!hold.allowed) {
            channelMentionLogger.warn('Mentioned agent skipped (credit gate denied)', {
              channelId: params.channelId,
              agentId: agent.id,
              error: hold.error,
            });
            continue;
          }
          let rawAskResult: unknown;
          try {
            // POL-8: a command's pages reach this agent's model only when their org allows the model its reply runs —
            // and, on the sender's own key, never from an org's drive (ADR 0009 I6). Judged once the gate decided the key.
            const agentCommands = await commandsForModel(
              gateCommandPlansForAgent(commandPlans, await agentRunSkillSettings({ id: agent.id, ...agent.skills }, params.sender.userId)),
              toolModelContext({ ...agent.runModel, keySource: hold.keySource }),
            );
            const commandContext = agentCommands.prompt;
            if (agentCommands.plans.length > 0) commandExecution = agentCommands.plans.map(commandExecutionDataFromPlan);
            rawAskResult = await askAgentExecute(
              {
                agentPath: `/${agent.title}`,
                agentId: agent.id,
                question,
                context: [
                  `You were mentioned in the channel "${params.channelTitle}".`,
                  'Respond directly to the latest request and use recent channel context when relevant.',
                  '',
                  'Recent channel transcript (oldest to newest):',
                  transcript,
                  ...(commandContext ? ['', commandContext] : []),
                ].join('\n'),
                conversationId: mentionConversationId,
                askedByPerson: true,
                ...(imageAttachments.length > 0 ? { imageAttachments } : {}),
              },
              {
                toolCallId: `channel-mention-ask-${params.sourceMessageId}-${agent.id}`,
                messages: [],
                experimental_context: buildMentionerContext(params, mentionConversationId, locationContext, hold.creditSpend, hold.keySource),
              }
            );
          } finally {
            hold.release();
          }

          if (!isAskAgentResult(rawAskResult)) {
            channelMentionLogger.error('Mentioned agent returned a malformed result; skipping', {
              channelId: params.channelId,
              agentId: agent.id,
              receivedType: typeof rawAskResult,
              receivedKeys:
                rawAskResult && typeof rawAskResult === 'object'
                  ? Object.keys(rawAskResult as Record<string, unknown>)
                  : null,
            });
            continue;
          }
          const askResult = rawAskResult;

          if (!askResult.success || !askResult.response || !askResult.response.trim()) {
            channelMentionLogger.warn('Mentioned agent returned no response', {
              channelId: params.channelId,
              agentId: agent.id,
              error: askResult.error,
            });
            continue;
          }

          replyContent = askResult.response.trim();
        }

        const trimmedParent = (params.parentId ?? '').trim();
        if (trimmedParent.length > 0) {
          // Thread-reply branch: route through the same transactional helper
          // users use, with `aiMeta` set so the reply renders as the agent's
          // identity and not the human user's. Auto-follow is handled inside
          // the repository (PR 3); we still need to fan out `thread_updated`
          // to the resulting follower set so other followers see the reply
          // in their inbox even though it was posted by the agent.
          await postAgentThreadReply({
            userId: params.sender.userId,
            channelId: params.channelId,
            content: replyContent,
            parentId: trimmedParent,
            agent,
            commandExecution,
            driveId: params.driveId,
          });
        } else {
          await sendChannelExecute(
            {
              channelId: params.channelId,
              content: replyContent,
            },
            {
              toolCallId: `channel-mention-send-${params.sourceMessageId}-${agent.id}`,
              messages: [],
              experimental_context: buildAgentActorContext(
                params,
                agent,
                mentionConversationId,
                locationContext,
                commandExecution,
              ),
            }
          );
        }
      } catch (error) {
        channelMentionLogger.error(
          'Failed to generate or post mentioned agent response',
          error instanceof Error ? error : undefined,
          {
            channelId: params.channelId,
            sourceMessageId: params.sourceMessageId,
            agentId: agent.id,
          }
        );
      }
    }
  } catch (error) {
    channelMentionLogger.error(
      'Failed to process channel agent mentions',
      error instanceof Error ? error : undefined,
      {
        channelId: params.channelId,
        sourceMessageId: params.sourceMessageId,
      }
    );
  }
}
