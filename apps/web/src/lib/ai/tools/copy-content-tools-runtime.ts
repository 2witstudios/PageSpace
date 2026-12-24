import { resolveUserAssistantIdentity } from '@/lib/ai/core/user-assistant-identity';
/**
 * Production wiring for `copy_content`.
 *
 * Kept separate from the factory so the factory (and its tests) never import
 * the DB or the sandbox driver — the same split `sandbox-tools-runtime.ts` uses
 * for `createSandboxTools`.
 *
 * Note which sandbox read this binds: `readSandboxFileForCopy`, NOT the
 * `readSandboxFile` behind the `readFile` tool. That one windows by line, clips
 * long lines and runs the injection seam, all of which are right for text going
 * to a model and all of which would corrupt bytes going to storage.
 *
 * Real files (uploaded FILE pages into the sandbox, sandbox files into the
 * drive) bind the binary runners instead — `writeSandboxBinaryFile` and
 * `readSandboxBinaryFileForCopy` — and read originals through the processor
 * (`fetchOriginalFromProcessor`), never raw storage, so decryption and the
 * page-bound authorization happen in one place.
 */

import type { Tool } from 'ai';
import { eq } from '@pagespace/db/operators';
import { db } from '@pagespace/db/db';
import { pages } from '@pagespace/db/schema/core';
import {
  readSandboxFileForCopy,
  writeSandboxFile,
  writeSandboxBinaryFile,
  readSandboxBinaryFileForCopy,
  copySandboxFile,
  MAX_BINARY_COPY_BYTES,
  DENIAL_MESSAGES,
  nameEnvironmentOnResult,
  type SandboxActorContext,
} from '@pagespace/lib/services/sandbox/tool-runners';
import { resolveUploadQuotaTarget, STORAGE_TIERS } from '@pagespace/lib/services/storage-limits';
import { getActorInfo, logFileActivity } from '@pagespace/lib/monitoring/activity-logger';
import { createFilePage } from '@/lib/upload/create-file-page';
import {
  enqueueProcessorJob,
  fetchOriginalFromProcessor,
  reclaimOrphanedOriginal,
  storeOriginalViaProcessor,
} from '@/lib/upload/processor-effects';
import { copyByteBudget, holdUntilHandedOff } from './copy-byte-budget';
import { fetchOriginalUnderBudget } from './copy-content-original-fetch';
import { fileSandboxBytesIntoDrive, type FileIntoDriveEffects } from './copy-content-file-page';
import { pageRepository } from '@pagespace/lib/repositories/page-repository';
import { loggers } from '@pagespace/lib/logging/logger-config';
import { applyPageMutation } from '@/services/api/page-mutation-service';
import { broadcastPageEvent, createPageEventPayload } from '@/lib/websocket';
import { canActorViewPage, canActorEditPage } from './actor-permissions';
import { buildAiMutationContext } from './page-write-tools';
import {
  buildRealSandboxRunDeps,
  productionResolveEnvironmentTarget,
  resolveSandboxActorContext,
  productionSandboxGate,
} from './sandbox-tools-runtime';
import { createCopyContentTools, type CopyContentDeps } from './copy-content-tools';
import type { ToolExecutionContext } from '../core/types';
import { toolActor } from './actor-permissions';

const copyLogger = loggers.ai.child({ module: 'copy-content-tools' });

/**
 * Resolve the actor, then the machine the call names (the conversation's own
 * when it names none), then gate on THAT machine's payer: the steps and order
 * `bash` takes, through the same resolver (#3319).
 */
async function openSandbox({ context, environmentId }: { context: ToolExecutionContext; environmentId?: string }) {
  const own = await resolveSandboxActorContext(context);
  if ('error' in own) return { ok: false as const, failure: { success: false as const, ...own } };
  const actor = toolActor(context);
  const resolved = await productionResolveEnvironmentTarget({ ctx: own, actor, environmentId: environmentId ?? own.conversationId });
  if (!resolved.ok) {
    const failure = {
      success: false as const,
      error: resolved.error,
      ...(resolved.reason && {
        reason: resolved.reason,
        recovery: { kind: 'conversation' as const, conversationId: own.conversationId },
      }),
    };
    return { ok: false as const, failure };
  }
  const { gateDriveId, ...payer } = resolved.payer;
  const ctx: SandboxActorContext = { ...own, homeEnvId: undefined, ...payer, environment: resolved.target };
  const decision = await productionSandboxGate({ ...ctx, driveId: gateDriveId }, actor);
  if (!decision.ok) {
    const failure = { success: false as const, error: decision.error, ...(decision.retryAfter && { retryAfter: decision.retryAfter }) };
    return { ok: false as const, failure: nameEnvironmentOnResult(resolved.target, failure) };
  }
  return {
    ok: true as const,
    ctx,
    deps: buildRealSandboxRunDeps({ actor }),
    /** Names the machine on a step's result, from the server's record of it. */
    named: <T extends object>(result: T) => nameEnvironmentOnResult(resolved.target, result),
  };
}

/**
 * The per-agent sandbox switch, read at CALL time.
 *
 * `filterToolsForSandboxEnablement` strips by tool NAME and runs once when the
 * tool set is assembled. `copy_content` is a workspace tool (its page->page arm
 * touches no sandbox and must work everywhere), so it is not in
 * `SANDBOX_TOOL_NAMES` and survives that filter — which would otherwise make it
 * a way around the switch. Checking here closes that, and only the file arms
 * ever call it.
 *
 * WHICH agent is the acting one matters. `ask_agent` builds a nested context
 * for the CONSULTED agent but inherits `chatSource` from the CALLER
 * (`agent-communication-tools.ts`), so keying on `chatSource.agentPageId` alone
 * would read the caller's switch while the consulted agent does the IO — the
 * same "one surface answers differently from the others" contradiction that
 * comment block warns about (#2460). `currentAgentId` is the nested context's
 * record of who is actually running, so it wins when present.
 *
 * No agent page at all means the Global Assistant or a workflow step, neither of
 * which applies the assembly-time filter either, so the answer is yes and the
 * `gate` remains the real authority. (The page-agent CONSULT route sets
 * `chatSource` to the consulted agent and binds its real conversation id
 * (SLP-1.5), so it is judged by that agent's switch like a page chat.)
 */
async function isSandboxEnabledForContext(context: ToolExecutionContext): Promise<boolean> {
  const actingAgentId =
    (context as ToolExecutionContext & { currentAgentId?: string }).currentAgentId ??
    context.chatSource?.agentPageId;
  if (!actingAgentId) return true;
  try {
    if (actingAgentId === context.chatSource?.agentPageId) {
      const assistant = await resolveUserAssistantIdentity(toolActor(context), context.conversationId);
      if (assistant?.kind === 'imago' && assistant.agentPageId === actingAgentId) return true;
    }
    const [row] = await db
      .select({ sandboxEnabled: pages.sandboxEnabled })
      .from(pages)
      .where(eq(pages.id, actingAgentId))
      .limit(1);
    return Boolean(row?.sandboxEnabled);
  } catch (error) {
    // Fail CLOSED: an unreadable switch must not read as "enabled".
    copyLogger.warn('copy_content: could not read the agent sandbox switch; denying file access', { error });
    return false;
  }
}

/** The production seams behind filing a sandbox file into the drive. */
const fileIntoDriveEffects: FileIntoDriveEffects = {
  createFilePage,
  storeOriginal: storeOriginalViaProcessor,
  reclaimOriginal: reclaimOrphanedOriginal,
  enqueueProcessorJob,
  broadcast: async ({ driveId, pageId, operation, parentId, title, type }) => {
    await broadcastPageEvent(createPageEventPayload(driveId, pageId, operation, { parentId, title, type }));
  },
  logActivity: async ({ userId, pageId, driveId, title, mimeType, fileSize, contentHash }) => {
    const actorInfo = await getActorInfo(userId);
    logFileActivity(userId, 'upload', { fileId: contentHash, fileName: title, fileType: mimeType, fileSize, driveId, pageId }, actorInfo);
  },
  logError: (message, error, metadata) => copyLogger.error(message, error, metadata),
};

const productionDeps: CopyContentDeps = {
  findPage: async (pageId) => {
    const page = await pageRepository.findById(pageId);
    if (!page) return null;
    return {
      id: page.id,
      title: page.title,
      type: page.type,
      contentMode: page.contentMode ?? null,
      content: page.content ?? null,
      driveId: page.driveId,
      revision: typeof page.revision === 'number' ? page.revision : null,
      filePath: page.filePath ?? null,
      fileSize: typeof page.fileSize === 'number' ? page.fileSize : null,
    };
  },

  canViewPage: (context, pageId) => canActorViewPage(context, pageId),
  canEditPage: (context, pageId) => canActorEditPage(context, pageId),

  writePageContent: async ({ page, newContent, context, metadata }) => {
    const mutationContext = await buildAiMutationContext(context, { metadata });
    await applyPageMutation({
      pageId: page.id,
      operation: 'update',
      updates: { content: newContent },
      updatedFields: ['content'],
      expectedRevision: typeof page.revision === 'number' ? page.revision : undefined,
      context: mutationContext,
    });
    await broadcastPageEvent(
      createPageEventPayload(page.driveId, page.id, 'content-updated', { title: page.title })
    );
  },

  readSandboxFile: async ({ path, environmentId, context }) => {
    const opened = await openSandbox({ context, environmentId });
    if (!opened.ok) return opened.failure;
    const result = await readSandboxFileForCopy({ path, ctx: opened.ctx, deps: opened.deps });
    return result.success
      ? opened.named({ success: true, content: result.content, bytes: result.bytes })
      : opened.named({ ...result, error: result.error ?? DENIAL_MESSAGES[result.reason] });
  },

  writeSandboxFile: async ({ path, content, environmentId, context }) => {
    const opened = await openSandbox({ context, environmentId });
    if (!opened.ok) return opened.failure;
    const result = await writeSandboxFile({ path, content, ctx: opened.ctx, deps: opened.deps });
    return result.success
      ? opened.named({ success: true, bytesWritten: result.bytesWritten })
      : opened.named({ ...result, error: result.error ?? DENIAL_MESSAGES[result.reason] });
  },

  fetchFileOriginal: ({ page, deadlineAt, context }) =>
    fetchOriginalUnderBudget(
      { page, deadlineAt },
      {
        budget: copyByteBudget,
        fetchOriginal: ({ pageId, filePath, maxBytes, deadlineAt: until }) =>
          fetchOriginalFromProcessor({ actor: toolActor(context), pageId, filePath, maxBytes, deadlineAt: until }),
        maxCopyBytes: MAX_BINARY_COPY_BYTES,
        budgetExhaustedMessage: DENIAL_MESSAGES.copy_budget_exhausted,
      }
    ),

  writeSandboxBinaryFile: async ({ path, content, deadlineAt, environmentId, context }) => {
    const opened = await openSandbox({ context, environmentId });
    if (!opened.ok) return opened.failure;
    const result = await writeSandboxBinaryFile({
      path,
      content,
      deadlineAt,
      ctx: opened.ctx,
      deps: opened.deps,
    });
    return result.success
      ? opened.named({ success: true, bytesWritten: result.bytesWritten })
      : opened.named({ ...result, error: result.error ?? DENIAL_MESSAGES[result.reason] });
  },

  readSandboxBinaryFile: async ({ path, maxBytes, deadlineAt, environmentId, context }) => {
    const opened = await openSandbox({ context, environmentId });
    if (!opened.ok) return opened.failure;
    // The runner probes the file's size and offers it here (between its two
    // sessions) BEFORE reading, so the bytes are reserved before they arrive.
    // holdUntilHandedOff gives the reservation back if the read fails OR throws.
    const { result, release } = await holdUntilHandedOff(copyByteBudget, (reserve) =>
      readSandboxBinaryFileForCopy({
        path,
        maxBytes: maxBytes ?? MAX_BINARY_COPY_BYTES,
        deadlineAt,
        admit: reserve,
        ctx: opened.ctx,
        deps: opened.deps,
      })
    );
    return result.success
      ? opened.named({ success: true, content: result.content, release })
      : opened.named({ ...result, error: result.error ?? DENIAL_MESSAGES[result.reason] });
  },

  // Inside the sandbox: nothing reaches this server, so nothing is reserved.
  copySandboxFile: async ({ fromPath, toPath, deadlineAt, environmentId, context }) => {
    const opened = await openSandbox({ context, environmentId });
    if (!opened.ok) return opened.failure;
    const result = await copySandboxFile({
      fromPath,
      toPath,
      deadlineAt,
      ctx: opened.ctx,
      deps: opened.deps,
    });
    return result.success
      ? opened.named({ success: true, bytesWritten: result.bytesWritten })
      : opened.named({ ...result, error: result.error ?? DENIAL_MESSAGES[result.reason] });
  },

  // The per-file limit of whoever PAYS for the drive's storage (the org for an
  // org drive, the owner otherwise) — the same target the quota check uses.
  resolveMaxFileSize: async ({ driveId, context }) => {
    const target = await resolveUploadQuotaTarget(context.userId, driveId);
    return target ? STORAGE_TIERS[target.quota.tier].maxFileSize : null;
  },

  createFilePage: ({ parent, title, path, content, deadlineAt, context }) =>
    fileSandboxBytesIntoDrive({ actor: toolActor(context), parent, title, path, content, deadlineAt }, fileIntoDriveEffects),

  isSandboxEnabledForContext,
};

export const copyContentTools: { copy_content: Tool } = createCopyContentTools(productionDeps);
