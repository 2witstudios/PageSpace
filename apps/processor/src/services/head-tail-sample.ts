/**
 * What the type detector needs of a file: its first and last bytes.
 *
 * Magika's standard_v3_3 model reads two blocks of `block_size` (4096) bytes,
 * one at each end, and nothing between (see its config.min.json, and
 * `_extractFeaturesFromBytes` in magika.js). The two blocks joined therefore
 * give it exactly the input the whole file would, so the answer is the same.
 */
export const SAMPLE_BLOCK_BYTES = 4096;

/** Takes a file in chunks and keeps only its two ends. */
export class HeadTailSample {
  private head = Buffer.alloc(0);
  private tail = Buffer.alloc(0);
  private seen = 0;

  add(chunk: Buffer): void {
    this.seen += chunk.length;
    if (this.head.length < SAMPLE_BLOCK_BYTES) {
      this.head = Buffer.concat([this.head, chunk.subarray(0, SAMPLE_BLOCK_BYTES - this.head.length)]);
    }
    // Copied, never a view: a view would keep the whole chunk in memory.
    this.tail =
      chunk.length >= SAMPLE_BLOCK_BYTES
        ? Buffer.from(chunk.subarray(chunk.length - SAMPLE_BLOCK_BYTES))
        : Buffer.concat([this.tail.subarray(Math.max(0, this.tail.length + chunk.length - SAMPLE_BLOCK_BYTES)), chunk]);
  }

  get size(): number {
    return this.seen;
  }

  /** The whole file while it is no longer than the two blocks, otherwise the blocks joined. */
  bytes(): Buffer {
    return joinSample(this.head, this.tail, this.seen);
  }
}

/** Joins the two ends of a file of `size` bytes, dropping what they share. */
export function joinSample(head: Buffer, tail: Buffer, size: number): Buffer {
  const shared = Math.max(0, head.length + tail.length - size);
  return Buffer.concat([head, tail.subarray(shared)]);
}
