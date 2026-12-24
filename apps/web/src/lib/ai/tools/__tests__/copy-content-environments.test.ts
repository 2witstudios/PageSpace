import { describe, it, expect } from 'vitest';
import {
  createCopyContentTools,
  copyContentInputSchema,
  type CopyContentDeps,
  type CopyPageRecord,
} from '../copy-content-tools';

/** `copy_content` file sides name an environment (#3319): the factory's half, on injected fakes. */

const OWN = 'sxpqdzsjb5kklmug8vsm1hbb';
const PIPELINE = 'a78aoz3je2ycbofz79zgez9q';
const BUILDER = 'dw9jthqyaza6ga3b6m5nmpqw';
const CONTEXT = { userId: 'u1', conversationId: OWN, chatSource: { type: 'global' } };
const BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]);
const PLACES: Record<string, { id: string; label: string }> = {
  [OWN]: { id: OWN, label: 'This conversation' },
  [PIPELINE]: { id: PIPELINE, label: 'video-pipeline' },
  [BUILDER]: { id: BUILDER, label: 'builder' },
};
const place = (id?: string) => PLACES[id ?? OWN];

const folder: CopyPageRecord = { id: 'folder', title: 'Renders', type: 'FOLDER', contentMode: null, content: null, driveId: 'd1' };
const doc: CopyPageRecord = { id: 'doc', title: 'Doc', type: 'DOCUMENT', contentMode: 'markdown', content: 'alpha\n', driveId: 'd1', revision: 1 };
const upload: CopyPageRecord = { id: 'upload', title: 'Clip.mp4', type: 'FILE', contentMode: 'html', content: '', driveId: 'd1', filePath: 'f'.repeat(64), fileSize: 6 };

type Call = { op: string; environmentId: string | undefined; path?: string };

function harness(over: Partial<CopyContentDeps> = {}) {
  const calls: Call[] = [];
  let released = 0;
  const deps: CopyContentDeps = {
    findPage: async (id) => [folder, doc, upload].find((p) => p.id === id) ?? null,
    canViewPage: async () => true,
    canEditPage: async () => true,
    writePageContent: async () => {},
    readSandboxFile: async ({ path, environmentId }) => {
      calls.push({ op: 'readText', environmentId, path });
      return { success: true, content: 'text\n', bytes: 5, environment: place(environmentId) };
    },
    writeSandboxFile: async ({ path, content, environmentId }) => {
      calls.push({ op: 'writeText', environmentId, path });
      return { success: true, bytesWritten: content.length, environment: place(environmentId) };
    },
    fetchFileOriginal: async () => ({ success: true, bytes: BYTES, release: () => { released += 1; } }),
    writeSandboxBinaryFile: async ({ path, content, environmentId }) => {
      calls.push({ op: 'writeBinary', environmentId, path });
      return { success: true, bytesWritten: content.byteLength, environment: place(environmentId) };
    },
    readSandboxBinaryFile: async ({ path, environmentId }) => {
      calls.push({ op: 'readBinary', environmentId, path });
      return { success: true, content: BYTES, release: () => { released += 1; }, environment: place(environmentId) };
    },
    copySandboxFile: async ({ fromPath, environmentId }) => {
      calls.push({ op: 'copyInside', environmentId, path: fromPath });
      return { success: true, bytesWritten: BYTES.byteLength, environment: place(environmentId) };
    },
    resolveMaxFileSize: async () => 1024,
    createFilePage: async ({ parent }) => ({ success: true, pageId: 'new', driveId: parent.driveId, mimeType: 'image/png' }),
    isSandboxEnabledForContext: async () => true,
    ...over,
  };
  const execute = (createCopyContentTools(deps).copy_content as unknown as {
    execute: (input: unknown, options: unknown) => Promise<Record<string, unknown>>;
  }).execute;
  const run = (input: unknown) => execute(copyContentInputSchema.parse(input), { experimental_context: CONTEXT });
  return { calls, run, released: () => released };
}

describe('copy_content — a file side names an environment', () => {
  it('files a file from the named environment into the drive', async () => {
    const h = harness();
    const result = await h.run({
      from: { kind: 'file', path: 'out/frame.png', environmentId: PIPELINE },
      to: { kind: 'new_file_page', parentId: 'folder', title: 'frame.png' },
    });
    expect(result).toMatchObject({ success: true, pageId: 'new', environment: place(PIPELINE) });
    expect(h.calls).toEqual([{ op: 'readBinary', environmentId: PIPELINE, path: 'out/frame.png' }]);
  });

  it('takes the source environment from to.environmentId on a new_file_page', async () => {
    const h = harness();
    await h.run({
      from: { kind: 'file', path: 'out/frame.png' },
      to: { kind: 'new_file_page', parentId: 'folder', title: 'frame.png', environmentId: PIPELINE },
    });
    expect(h.calls).toEqual([{ op: 'readBinary', environmentId: PIPELINE, path: 'out/frame.png' }]);
  });

  it('writes page text, and an uploaded file, into the named environment', async () => {
    const h = harness();
    const to = { kind: 'file', path: 'in/x', environmentId: PIPELINE };
    expect(await h.run({ from: { kind: 'page', pageId: 'doc' }, to })).toMatchObject({ success: true, environment: place(PIPELINE) });
    expect(await h.run({ from: { kind: 'page', pageId: 'upload' }, to })).toMatchObject({ success: true, environment: place(PIPELINE) });
    expect(h.calls).toEqual([
      { op: 'writeText', environmentId: PIPELINE, path: 'in/x' },
      { op: 'writeBinary', environmentId: PIPELINE, path: 'in/x' },
    ]);
  });

  it('reads text for a page from the named environment', async () => {
    const h = harness();
    const result = await h.run({
      from: { kind: 'file', path: 'notes.md', environmentId: PIPELINE },
      to: { kind: 'page', pageId: 'doc', mode: 'append' },
    });
    expect(result).toMatchObject({ success: true, environment: place(PIPELINE) });
    expect(h.calls).toEqual([{ op: 'readText', environmentId: PIPELINE, path: 'notes.md' }]);
  });
});

describe('copy_content — file to file across environments', () => {
  const copy = (from?: string, to?: string) => ({
    from: { kind: 'file', path: 'a.png', ...(from && { environmentId: from }) },
    to: { kind: 'file', path: 'b.png', ...(to && { environmentId: to }) },
  });

  it('stays inside the machine when both sides are the same one', async () => {
    const h = harness();
    await h.run(copy(PIPELINE, PIPELINE));
    await h.run(copy());
    // The conversation's own id is the omitted default, spelled out.
    await h.run(copy(OWN));
    expect(h.calls.map(({ op, environmentId }) => [op, environmentId])).toEqual([
      ['copyInside', PIPELINE], ['copyInside', undefined], ['copyInside', OWN],
    ]);
  });

  it.each([[PIPELINE, undefined], [undefined, PIPELINE], [PIPELINE, BUILDER]])('moves the bytes from %s to %s', async (from, to) => {
    const h = harness();
    const result = await h.run(copy(from, to));
    expect(result).toMatchObject({ success: true, path: 'b.png', bytesCopied: BYTES.byteLength, sourceEnvironment: place(from), environment: place(to) });
    expect(h.calls).toEqual([
      { op: 'readBinary', environmentId: from, path: 'a.png' },
      { op: 'writeBinary', environmentId: to, path: 'b.png' },
    ]);
    expect(h.released()).toBe(1);
  });

  it('writes nothing for an empty source or a failed read, and frees the bytes when the write fails', async () => {
    let released = 0;
    const empty = harness({ readSandboxBinaryFile: async () => ({ success: true, content: new Uint8Array(), release: () => { released += 1; } }) });
    expect(await empty.run(copy(PIPELINE))).toMatchObject({ success: false, error: 'Source is empty' });
    expect(empty.calls).toEqual([]);
    expect(released).toBe(1);

    const unread = harness({ readSandboxBinaryFile: async () => ({ success: false, error: 'No such file.', environment: place(PIPELINE) }) });
    expect(await unread.run(copy(PIPELINE))).toMatchObject({ success: false, message: 'No such file.', environment: place(PIPELINE) });
    expect(unread.calls).toEqual([]);

    const unwritten = harness({ writeSandboxBinaryFile: async () => ({ success: false, error: 'Disk full.', environment: place() }) });
    expect(await unwritten.run(copy(PIPELINE))).toMatchObject({ success: false, message: 'Disk full.', environment: place() });
    expect(unwritten.released()).toBe(1);
  });
});

describe('copy_content — refusals from a named environment', () => {
  it('names the environment that refused', async () => {
    const h = harness({ writeSandboxFile: async () => ({ success: false, error: 'Paused.', environment: place(PIPELINE) }) });
    expect(await h.run({ from: { kind: 'page', pageId: 'doc' }, to: { kind: 'file', path: 'x', environmentId: PIPELINE } }))
      .toMatchObject({ success: false, message: 'Paused.', environment: place(PIPELINE) });
  });

  it('keeps what request_env_approval needs when a person\'s computer asks first', async () => {
    const h = harness({
      writeSandboxFile: async () => ({
        success: false, error: 'Waiting for the owner.', reason: 'local_approval_required', challengeId: 'ch1', envId: PIPELINE,
      }),
    });
    expect(await h.run({ from: { kind: 'page', pageId: 'doc' }, to: { kind: 'file', path: 'x', environmentId: PIPELINE } }))
      .toMatchObject({ success: false, reason: 'local_approval_required', challengeId: 'ch1', envId: PIPELINE });
  });
});

describe('copy_content — environmentId in the schema', () => {
  const accepts = (input: unknown) => copyContentInputSchema.safeParse(input).success;
  const file = { kind: 'file', path: 'x' };
  const page = { kind: 'page', pageId: 'doc' };

  it('refuses an id that is not one, on either side', () => {
    expect(accepts({ from: { ...file, environmentId: 'video-pipeline' }, to: { ...page, mode: 'append' } })).toBe(false);
    expect(accepts({ from: page, to: { ...file, environmentId: 'main' } })).toBe(false);
  });

  it('refuses it on a page side, where it would be ignored', () => {
    expect(accepts({ from: { ...page, environmentId: PIPELINE }, to: file })).toBe(false);
    expect(accepts({ from: file, to: { ...page, mode: 'append', environmentId: PIPELINE } })).toBe(false);
  });

  it('refuses a new_file_page whose two sides name different environments', () => {
    const to = { kind: 'new_file_page', parentId: 'folder', title: 'x.png' };
    expect(accepts({ from: { ...file, environmentId: PIPELINE }, to: { ...to, environmentId: BUILDER } })).toBe(false);
    expect(accepts({ from: { ...file, environmentId: PIPELINE }, to: { ...to, environmentId: PIPELINE } })).toBe(true);
  });
});
