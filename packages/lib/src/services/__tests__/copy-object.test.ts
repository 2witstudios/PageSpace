import { describe, expect, it, vi } from 'vitest';
import type { S3Client } from '@aws-sdk/client-s3';
import { copyObject } from '../copy-object';

const send = vi.fn(async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
  if (command.constructor.name === 'CreateMultipartUploadCommand') return { UploadId: 's3' };
  if (command.constructor.name === 'UploadPartCopyCommand') return { CopyPartResult: { ETag: `e${command.input.PartNumber}` } };
  return {};
});

// The ranges themselves, and what happens when one fails, are tested through the processor's upload store.
describe('copyObject', () => {
  it('copies between buckets, in ranges above what one copy may take', async () => {
    const copy = (size: number) => copyObject({
      client: { send } as unknown as S3Client,
      from: { bucket: 'uploads', key: 'files/h/original' },
      to: { bucket: 'evidence', key: 'cases/c/h/original' },
      size,
    });
    const sent = () => send.mock.calls.map(([command]) => command);

    await copy(5 * 1024 ** 3);
    expect(sent().map((c) => c.constructor.name)).toEqual(['CopyObjectCommand']);
    expect(sent()[0].input).toEqual({ Bucket: 'evidence', Key: 'cases/c/h/original', CopySource: 'uploads/files/h/original' });

    send.mockClear();
    await copy(5 * 1024 ** 3 + 1);
    const parts = sent().filter((c) => c.constructor.name === 'UploadPartCopyCommand');
    expect(parts).toHaveLength(6);
    expect(parts.every((c) => c.input.Bucket === 'evidence' && c.input.CopySource === 'uploads/files/h/original')).toBe(true);
    expect(parts[parts.length - 1].input.CopySourceRange).toBe(`bytes=${5 * 1024 ** 3}-${5 * 1024 ** 3}`);
    expect(sent()[sent().length - 1].constructor.name).toBe('CompleteMultipartUploadCommand');
  });
});
