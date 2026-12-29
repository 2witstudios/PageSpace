import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UIMessage } from 'ai';

const where = vi.fn();
vi.mock('@pagespace/db/db', () => ({ db: { select: () => ({ from: () => ({ where }) }) } }));

vi.stubEnv('AWS_ENDPOINT_URL_S3', 'https://storage.example.com');
vi.stubEnv('AWS_REGION', 'auto');
vi.stubEnv('AWS_ACCESS_KEY_ID', 'test-key');
vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test-secret');
vi.stubEnv('BUCKET_NAME', 'files');

import { buildChatAttachmentKey, getChatAttachmentUrl, isLiveChatAttachmentUrl } from '../chat-attachment-storage';
import { mayUseStoredImages } from '../chat-attachment-access';

const KEY = buildChatAttachmentKey('a'.repeat(64));
const OTHER_KEY = buildChatAttachmentKey('b'.repeat(64));
const UNSIGNED_URL = `https://files.storage.example.com/${KEY}`;

const sent = (...urls: string[]) => [{
  id: 'm1', role: 'user', parts: urls.map((url) => ({ type: 'file', url, mediaType: 'image/png' })),
}] as UIMessage[];
const stored = (storageKey: string) => ({
  content: JSON.stringify({ textParts: ['hi'], partsOrder: [], fileParts: [{ storageKey }] }),
});

beforeEach(() => {
  where.mockReset();
  where.mockResolvedValue([]);
});

describe('mayUseStoredImages', () => {
  it('passes new images without asking the database', async () => {
    expect(await mayUseStoredImages(sent('data:image/png;base64,AAAA'), null)).toBe(true);
    expect(where).not.toHaveBeenCalled();
  });

  it.each([['the key', KEY], ['an unsigned link', UNSIGNED_URL]])('refuses an image named by %s that the conversation does not hold', async (_label, url) => {
    expect(await mayUseStoredImages(sent(url), 'conv-1')).toBe(false);
    expect(await mayUseStoredImages(sent(url), null)).toBe(false);
  });

  it('accepts one the conversation holds, so a message can be sent again', async () => {
    where.mockResolvedValue([stored(KEY)]);
    expect(await mayUseStoredImages(sent(KEY), 'conv-1')).toBe(true);
  });

  it('needs every image, not one of them', async () => {
    where.mockResolvedValue([stored(KEY)]);
    expect(await mayUseStoredImages(sent(KEY, OTHER_KEY), 'conv-1')).toBe(false);
  });

  it('does not count a message that only mentions the image in its text', async () => {
    where.mockResolvedValue([
      { content: `look at ${KEY}` },
      { content: JSON.stringify({ textParts: [KEY], partsOrder: [], originalContent: KEY }) },
    ]);
    expect(await mayUseStoredImages(sent(KEY), 'conv-1')).toBe(false);
  });

  it('accepts a link we signed that still works, with no conversation at all', async () => {
    expect(await mayUseStoredImages(sent(await getChatAttachmentUrl(KEY)), null)).toBe(true);
  });
});

describe('isLiveChatAttachmentUrl', () => {
  it('refuses a link once it has expired', async () => {
    const url = await getChatAttachmentUrl(KEY);
    expect(await isLiveChatAttachmentUrl(url)).toBe(true);
    expect(await isLiveChatAttachmentUrl(url, new Date(Date.now() + 2 * 3600 * 1000))).toBe(false);
  });

  it('refuses a signature moved to another image, date or lifetime, or altered', async () => {
    const url = await getChatAttachmentUrl(KEY);
    const changed = (name: string, value: string) => {
      const u = new URL(url);
      u.searchParams.set(name, value);
      return u.toString();
    };
    const later = new Date(Date.now() + 3600 * 1000).toISOString().replace(/[-:]|\.\d+/g, '');
    for (const forged of [
      url.replace('a'.repeat(64), 'b'.repeat(64)),
      changed('X-Amz-Date', later),
      changed('X-Amz-Expires', '604800'),
      changed('X-Amz-Signature', '0'.repeat(64)),
    ]) {
      expect(await isLiveChatAttachmentUrl(forged)).toBe(false);
    }
  });
});
