/**
 * `createStreamScrubber` — removes known secret values from a byte stream that
 * arrives in arbitrary chunks (ADR 0009 I4). Pure: no I/O, no clock.
 *
 * A value split across two chunks is still caught: after scrubbing, the last
 * `longest - 1` bytes are held back until the next chunk (or `flush`), so any
 * occurrence lies wholly inside the text being scrubbed. Matching is byte-exact
 * (the stream is read as latin1, which maps each byte to one code unit), so a
 * multi-byte character cut at a chunk boundary is never mangled.
 */
export const SCRUBBED = '[redacted]';
const MIN_SCRUB_LENGTH = 8;

export type StreamScrubber = {
  readonly push: (chunk: Uint8Array) => Uint8Array;
  readonly flush: () => Uint8Array;
  /** Whether any value was removed so far. */
  readonly redacted: () => boolean;
};

const toLatin1 = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
const fromLatin1 = (text: string) => new Uint8Array(Buffer.from(text, 'latin1'));

export function createStreamScrubber({ knownValues }: { readonly knownValues: readonly string[] }): StreamScrubber {
  // Longest first, so a value that contains another is removed whole.
  const needles = [...new Set(knownValues.filter((value) => value.length >= MIN_SCRUB_LENGTH).map((value) => toLatin1(new TextEncoder().encode(value))))].sort((a, b) => b.length - a.length);
  const hold = needles.length === 0 ? 0 : needles[0]!.length - 1;
  let pending = '';
  let removed = false;

  const scrub = (text: string) => {
    let out = text;
    for (const needle of needles) {
      if (out.includes(needle)) {
        out = out.split(needle).join(SCRUBBED);
        removed = true;
      }
    }
    return out;
  };

  return {
    push(chunk) {
      pending = scrub(pending + toLatin1(chunk));
      if (pending.length <= hold) return new Uint8Array(0);
      const out = pending.slice(0, pending.length - hold);
      pending = pending.slice(pending.length - hold);
      return fromLatin1(out);
    },
    flush() {
      const out = scrub(pending);
      pending = '';
      return fromLatin1(out);
    },
    redacted: () => removed,
  };
}
