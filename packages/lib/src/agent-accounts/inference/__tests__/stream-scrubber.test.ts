import { describe, it, expect } from 'vitest';
import { createStreamScrubber, SCRUBBED } from '../stream-scrubber';

const KEY = 'sk-or-v1-0123456789abcdef0123456789abcdef';
const enc = (text: string) => new TextEncoder().encode(text);
const run = (chunks: readonly Uint8Array[], knownValues: readonly string[] = [KEY]) => {
  const scrubber = createStreamScrubber({ knownValues });
  const parts = [...chunks.map((chunk) => scrubber.push(chunk)), scrubber.flush()];
  return { text: Buffer.concat(parts.map((part) => Buffer.from(part))).toString('utf8'), redacted: scrubber.redacted() };
};

describe('createStreamScrubber', () => {
  it('given a stream that never contains the key, should pass every byte through unchanged', () => {
    const body = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n';
    expect(run([enc(body.slice(0, 7)), enc(body.slice(7))])).toEqual({ text: body, redacted: false });
  });

  it('given the key echoed inside one chunk, should remove it', () => {
    expect(run([enc(`data: {"echo":"${KEY}"}\n\n`)])).toEqual({ text: `data: {"echo":"${SCRUBBED}"}\n\n`, redacted: true });
  });

  it('given the key split across chunks at every possible point, should still remove it', () => {
    const body = `before ${KEY} after`;
    const actual = new Set(Array.from({ length: body.length - 1 }, (_, cut) => run([enc(body.slice(0, cut + 1)), enc(body.slice(cut + 1))]).text));
    expect([...actual]).toEqual([`before ${SCRUBBED} after`]);
  });

  it('given the key arriving one byte at a time, should remove it', () => {
    const body = `x${KEY}y`;
    expect(run([...enc(body)].map((byte) => Uint8Array.of(byte))).text).toBe(`x${SCRUBBED}y`);
  });

  it('given a multi-byte character cut at a chunk boundary, should keep it intact', () => {
    const bytes = enc('héllo — ok');
    expect(run([bytes.slice(0, 2), bytes.slice(2)]).text).toBe('héllo — ok');
  });

  it('given both the key and its "Bearer" form, should remove the longer form whole', () => {
    expect(run([enc(`a Bearer ${KEY} b`)], [KEY, `Bearer ${KEY}`]).text).toBe(`a ${SCRUBBED} b`);
  });

  it('given values too short to be secrets, should not scrub them', () => {
    expect(run([enc('the cat sat')], ['cat']).text).toBe('the cat sat');
  });
});
