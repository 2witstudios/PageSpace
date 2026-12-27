import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The production wiring of copy_content's file sides (#3319): the target comes
 * from THE resolver `bash` uses, and the gate runs on that target's payer.
 */

const OWN = 'sxpqdzsjb5kklmug8vsm1hbb';
const PIPELINE = 'a78aoz3je2ycbofz79zgez9q';
const FOREIGN = 'dw9jthqyaza6ga3b6m5nmpqw';
const UNREACHABLE = 'No environment with that id. Call list_environments.';

const mocks = vi.hoisted(() => ({
  resolveTarget: vi.fn(),
  gate: vi.fn(),
  readBinary: vi.fn(),
  writeText: vi.fn(),
  copyInside: vi.fn(),
  fileIntoDrive: vi.fn(),
  writeBinary: vi.fn(),
  fetchOriginal: vi.fn(),
  loadStoredFileSize: vi.fn(),
}));

vi.mock('../sandbox-tools-runtime', () => ({
  buildRealSandboxRunDeps: () => ({}),
  resolveSandboxActorContext: async () => ({
    userId: 'u1', tenantId: 'u1', ownerId: 'u1', conversationId: OWN, driveId: 'home', tier: 'free', homeEnvId: 'home-env',
    conversationKind: 'global',
  }),
  productionResolveEnvironmentTarget: mocks.resolveTarget,
  productionSandboxGate: mocks.gate,
}));
vi.mock('@pagespace/lib/services/sandbox/tool-runners', async (original) => ({
  ...(await original<typeof import('@pagespace/lib/services/sandbox/tool-runners')>()),
  readSandboxBinaryFileForCopy: mocks.readBinary,
  writeSandboxFile: mocks.writeText,
  writeSandboxBinaryFile: mocks.writeBinary,
  copySandboxFile: mocks.copyInside,
}));
vi.mock('@pagespace/lib/repositories/page-repository', () => ({
  pageRepository: {
    findById: async (id: string) => id === 'clip' ? {
      id, title: 'clip.mov', type: 'FILE', contentMode: 'html', content: '', driveId: 'd1', revision: 1,
      // What pages.fileSize, a 32-bit float, hands back for a 50,233,450-byte upload.
      filePath: 'f'.repeat(64), fileSize: Math.fround(50_233_450),
    } : ({
      id, title: 'Doc', type: id === 'folder' ? 'FOLDER' : 'DOCUMENT', contentMode: 'markdown', content: 'alpha\n', driveId: 'd1', revision: 1,
    }),
  },
}));
vi.mock('../actor-permissions', () => ({
  canActorViewPage: async () => true,
  canActorEditPage: async () => true,
  toolActor: () => ({ userId: 'u1' }),
}));
vi.mock('@pagespace/lib/services/storage-limits', () => ({
  resolveUploadQuotaTarget: async () => ({ quota: { tier: 'pro' } }),
  STORAGE_TIERS: { pro: { maxFileSize: 1000 } },
}));
vi.mock('../copy-content-file-page', () => ({ fileSandboxBytesIntoDrive: mocks.fileIntoDrive }));
vi.mock('../page-write-tools', () => ({ buildAiMutationContext: vi.fn() }));
vi.mock('@/services/api/page-mutation-service', () => ({ applyPageMutation: vi.fn() }));
vi.mock('@/lib/upload/create-file-page', () => ({ createFilePage: vi.fn() }));
vi.mock('@/lib/upload/processor-effects', () => ({
  enqueueProcessorJob: vi.fn(), fetchOriginalFromProcessor: mocks.fetchOriginal, reclaimOrphanedOriginal: vi.fn(), storeOriginalViaProcessor: vi.fn(),
}));
vi.mock('@/lib/upload/stored-content-hash', () => ({ loadStoredFileSize: mocks.loadStoredFileSize }));
vi.mock('@/lib/websocket', () => ({ broadcastPageEvent: vi.fn(), createPageEventPayload: vi.fn() }));
vi.mock('@/lib/ai/core/user-assistant-identity', () => ({ resolveUserAssistantIdentity: vi.fn() }));

import { copyContentTools } from '../copy-content-tools-runtime';

const run = (input: unknown): Promise<Record<string, unknown>> =>
  (copyContentTools.copy_content as unknown as { execute: (i: unknown, o: unknown) => Promise<Record<string, unknown>> })
    .execute(input, { experimental_context: { userId: 'u1', conversationId: OWN, chatSource: { type: 'global' } } });

const payer = { driveId: 'studio', ownerId: 'studio-owner', tenantId: 'studio-owner', tier: 'pro', gateDriveId: 'studio' };
const target = { id: PIPELINE, kind: 'environment', label: 'video-pipeline', driveId: 'studio', substrate: 'sprite' };
const environment = { id: PIPELINE, label: 'video-pipeline' };

beforeEach(() => {
  vi.clearAllMocks();
  // The incident: the conversation's own sandbox is down, a named environment is up.
  mocks.resolveTarget.mockImplementation(async ({ environmentId }: { environmentId: string }) => {
    if (environmentId === PIPELINE) return { ok: true, target, payer };
    if (environmentId === OWN) return { ok: false, error: 'The default environment is unavailable.', reason: 'assistant_default_unavailable' };
    return { ok: false, error: UNREACHABLE };
  });
  mocks.gate.mockResolvedValue({ ok: true });
  mocks.readBinary.mockResolvedValue({ success: true, path: 'x', content: Buffer.from([1, 2, 3]), bytes: 3 });
  mocks.writeText.mockResolvedValue({ success: true, path: 'x', bytesWritten: 6 });
  mocks.copyInside.mockResolvedValue({ success: true, path: 'x', bytesWritten: 3 });
  mocks.fileIntoDrive.mockResolvedValue({ success: true, pageId: 'new', driveId: 'd1', mimeType: 'image/png' });
});

const fileIt = (environmentId?: string) => ({
  from: { kind: 'file', path: 'out/frame.png', ...(environmentId && { environmentId }) },
  to: { kind: 'new_file_page', parentId: 'folder', title: 'frame.png' },
});

describe('copy_content on a named environment while the own sandbox is unavailable', () => {
  it('files a file from the named environment into the drive', async () => {
    expect(await run(fileIt(PIPELINE))).toMatchObject({ success: true, pageId: 'new', environment });
    expect(mocks.readBinary.mock.calls[0][0].ctx).toMatchObject({ environment: target, driveId: 'studio', ownerId: 'studio-owner', tier: 'pro' });
  });

  it('writes a page into the named environment', async () => {
    expect(await run({ from: { kind: 'page', pageId: 'doc' }, to: { kind: 'file', path: 'x.md', environmentId: PIPELINE } }))
      .toMatchObject({ success: true, environment });
    expect(mocks.writeText.mock.calls[0][0].ctx.environment).toBe(target);
  });

  it('gates on the target\'s payer, never the conversation\'s Home', async () => {
    await run(fileIt(PIPELINE));
    const [gated] = mocks.gate.mock.calls[0];
    expect(gated).toMatchObject({ driveId: 'studio', ownerId: 'studio-owner', tenantId: 'studio-owner', tier: 'pro' });
    expect(gated.homeEnvId).toBeUndefined();
  });

  it('gates a person\'s own computer without a drive role, and still bills its drive', async () => {
    const local = { ...target, substrate: 'local' };
    mocks.resolveTarget.mockResolvedValue({ ok: true, target: local, payer: { ...payer, gateDriveId: undefined } });
    await run(fileIt(PIPELINE));
    expect(mocks.gate.mock.calls[0][0].driveId).toBeUndefined();
    expect(mocks.readBinary.mock.calls[0][0].ctx.driveId).toBe('studio');
  });

  it('still refuses the own sandbox, with its recovery', async () => {
    expect(await run(fileIt())).toMatchObject({
      success: false, reason: 'assistant_default_unavailable', recovery: { kind: 'conversation', conversationId: OWN },
    });
    expect(mocks.readBinary).not.toHaveBeenCalled();
  });

  it('refuses an unknown or foreign id in the resolver\'s words, and touches no machine', async () => {
    expect(await run(fileIt(FOREIGN))).toMatchObject({ success: false, message: UNREACHABLE });
    expect(mocks.gate).not.toHaveBeenCalled();
    expect(mocks.readBinary).not.toHaveBeenCalled();
    expect(mocks.fileIntoDrive).not.toHaveBeenCalled();
  });

  it('names the environment whose gate refused, with its retry hint', async () => {
    mocks.gate.mockResolvedValue({ ok: false, reason: 'quota', error: 'Too many runs.', retryAfter: 30 });
    expect(await run(fileIt(PIPELINE))).toMatchObject({ success: false, message: 'Too many runs.', retryAfter: 30, environment });
    expect(mocks.readBinary).not.toHaveBeenCalled();
  });
});

describe('copy_content of an upload whose page size was rounded by the float column', () => {
  const REAL_SIZE = 50_233_450;

  it('copies the file, reserving its exact stored size', async () => {
    expect(Math.fround(REAL_SIZE)).toBe(50_233_448);
    mocks.loadStoredFileSize.mockResolvedValue(REAL_SIZE);
    // The processor's contract: refuse, never truncate, above maxBytes.
    mocks.fetchOriginal.mockImplementation(async ({ maxBytes }: { maxBytes: number }) =>
      REAL_SIZE > maxBytes
        ? { success: false, reason: 'over_limit', error: 'too large' }
        : { success: true, bytes: Uint8Array.from([1, 2, 3]) });
    mocks.writeBinary.mockResolvedValue({ success: true, path: 'clip.mov', bytesWritten: 3 });

    const result = await run({ from: { kind: 'page', pageId: 'clip' }, to: { kind: 'file', path: 'clip.mov', environmentId: PIPELINE } });

    expect(result).toMatchObject({ success: true, environment });
    expect(mocks.loadStoredFileSize).toHaveBeenCalledWith('f'.repeat(64));
    expect(mocks.fetchOriginal.mock.calls[0][0].maxBytes).toBe(REAL_SIZE);
  });
});
