import { describe, it, expect } from 'vitest';
import { capToolOutput, measureToolOutputChars } from '../tool-output-cap';

const size = (value: unknown) => measureToolOutputChars(value);

describe('capToolOutput', () => {
  describe('outputs within budget', () => {
    it('returns the same reference for an object under budget', () => {
      const output = { success: true, content: 'short' };
      expect(capToolOutput(output, 1000)).toBe(output);
    });

    it('returns an output exactly at budget untouched', () => {
      const output = { success: true, content: 'x'.repeat(100) };
      const budget = size(output);
      expect(capToolOutput(output, budget)).toBe(output);
    });

    it('returns a string exactly at budget untouched', () => {
      const output = 'y'.repeat(50);
      const budget = size(output);
      expect(capToolOutput(output, budget)).toBe(output);
    });

    it('passes scalars, null and undefined through', () => {
      expect(capToolOutput(undefined, 1)).toBeUndefined();
      expect(capToolOutput(null, 1)).toBeNull();
      expect(capToolOutput(12345678, 1)).toBe(12345678);
      expect(capToolOutput(true, 1)).toBe(true);
    });
  });

  describe('string outputs', () => {
    it('truncates an over-budget string to fit, keeping its head and saying so', () => {
      const output = 'a'.repeat(10_000);
      const capped = capToolOutput(output, 500);
      expect(typeof capped).toBe('string');
      expect(size(capped)).toBeLessThanOrEqual(500);
      expect((capped as string).startsWith('aaaa')).toBe(true);
      expect(capped).toContain('[truncated:');
      expect(capped).toContain('of 10000 chars');
    });

    it('does not split a surrogate pair at the cut', () => {
      const output = '😀'.repeat(5_000);
      const capped = capToolOutput(output, 301) as string;
      const head = capped.slice(0, capped.indexOf('\n[truncated:'));
      // Every code unit of the head belongs to a whole emoji.
      expect(head.length % 2).toBe(0);
      expect(/[\uD800-\uDBFF]$/.test(head)).toBe(false);
    });
  });

  describe('object outputs', () => {
    it('truncates the largest string leaf first and leaves small fields intact', () => {
      const output = {
        success: true,
        pageId: 'page-1',
        title: 'Doc',
        summary: 'Read "Doc" (2000 lines)',
        content: 'line\n'.repeat(20_000),
      };
      const capped = capToolOutput(output, 4_000) as Record<string, unknown>;

      expect(size(capped)).toBeLessThanOrEqual(4_000);
      expect(capped.success).toBe(true);
      expect(capped.pageId).toBe('page-1');
      expect(capped.title).toBe('Doc');
      expect(capped.summary).toBe(output.summary);
      expect(typeof capped.content).toBe('string');
      expect((capped.content as string).startsWith('line\nline\n')).toBe(true);
      expect(capped.content).toContain('[truncated:');
    });

    it('marks the result truncated with the original serialized size', () => {
      const output = { content: 'z'.repeat(9_000) };
      const capped = capToolOutput(output, 1_000) as Record<string, unknown>;
      expect(capped.truncated).toBe(true);
      expect(capped.originalChars).toBe(size(output));
    });

    it('cuts several large leaves down to a shared level rather than emptying one', () => {
      const output = { a: 'a'.repeat(6_000), b: 'b'.repeat(6_000), small: 's'.repeat(100) };
      const capped = capToolOutput(output, 4_000) as Record<string, string>;
      expect(size(capped)).toBeLessThanOrEqual(4_000);
      expect(capped.small).toBe(output.small);
      // Equal inputs are cut to equal lengths.
      expect(capped.a.length).toBe(capped.b.length);
      expect(capped.a.length).toBeGreaterThan(1_000);
    });

    it('caps string leaves nested inside objects and arrays', () => {
      const output = {
        success: true,
        results: [
          { id: 'r1', body: 'x'.repeat(20_000), meta: { note: 'keep me' } },
          { id: 'r2', body: 'short body', meta: { note: 'and me', deep: { text: 'q'.repeat(20_000) } } },
        ],
      };
      const capped = capToolOutput(output, 6_000) as {
        success: boolean;
        truncated: boolean;
        results: Array<{ id: string; body: string; meta: { note: string; deep?: { text: string } } }>;
      };
      expect(size(capped)).toBeLessThanOrEqual(6_000);
      expect(capped.truncated).toBe(true);
      expect(capped.results).toHaveLength(2);
      expect(capped.results[0].id).toBe('r1');
      expect(capped.results[0].meta.note).toBe('keep me');
      expect(capped.results[0].body).toContain('[truncated:');
      expect(capped.results[1].body).toBe('short body');
      expect(capped.results[1].meta.deep?.text).toContain('[truncated:');
    });

    it('trims long arrays of small items when cutting strings cannot fit the budget', () => {
      const output = {
        success: true,
        pages: Array.from({ length: 5_000 }, (_, i) => ({ id: `p${i}`, title: `Page ${i}`, type: 'DOCUMENT' })),
      };
      const capped = capToolOutput(output, 8_000) as {
        success: boolean;
        truncated: boolean;
        pages: Array<{ id: string; title: string; type: string }>;
      };
      expect(size(capped)).toBeLessThanOrEqual(8_000);
      expect(capped.success).toBe(true);
      expect(capped.truncated).toBe(true);
      expect(Array.isArray(capped.pages)).toBe(true);
      expect(capped.pages.length).toBeGreaterThan(10);
      expect(capped.pages.length).toBeLessThan(5_000);
      // The kept items are the leading ones, intact.
      expect(capped.pages[0]).toEqual({ id: 'p0', title: 'Page 0', type: 'DOCUMENT' });
    });

    it('records how many items a nested array cut kept, keyed by its path', () => {
      const output = {
        success: true,
        pages: Array.from({ length: 5_000 }, (_, i) => ({ id: `p${i}`, title: `Page ${i}`, type: 'DOCUMENT' })),
      };
      const capped = capToolOutput(output, 8_000) as {
        pages: unknown[];
        truncatedArrays: Record<string, string>;
      };
      expect(capped.truncatedArrays).toEqual({ pages: `showing ${capped.pages.length} of 5000 items` });
      // Every kept element keeps its type: no marker is mixed into the array.
      expect(capped.pages.every((page) => typeof page === 'object')).toBe(true);
    });

    it('names nested array paths with their indices', () => {
      const output = {
        results: [
          { id: 'r0', hits: Array.from({ length: 3_000 }, (_, i) => `hit ${i}`) },
        ],
      };
      const capped = capToolOutput(output, 4_000) as { truncatedArrays: Record<string, string> };
      expect(Object.keys(capped.truncatedArrays)).toEqual(['results[0].hits']);
      expect(capped.truncatedArrays['results[0].hits']).toMatch(/^showing \d+ of 3000 items$/);
    });

    it('marks a top-level array whose tail was cut with a trailing note element', () => {
      const output = Array.from({ length: 50_000 }, (_, i) => ({ id: `p${i}`, title: `Page ${i}` }));
      const capped = capToolOutput(output, 8_000) as unknown[];
      expect(size(capped)).toBeLessThanOrEqual(8_000);
      const note = capped[capped.length - 1];
      expect(note).toMatch(/^\[truncated: showing \d+ of 50000 items\]$/);
      expect(note).toBe(`[truncated: showing ${capped.length - 1} of 50000 items]`);
      expect(capped[0]).toEqual({ id: 'p0', title: 'Page 0' });
    });

    it('keeps the first item total when an array cut is capped again tighter', () => {
      const output = {
        pages: Array.from({ length: 5_000 }, (_, i) => ({ id: `p${i}`, title: `Page ${i}` })),
      };
      const persisted = capToolOutput(output, 40_000);
      const modelView = capToolOutput(persisted, 4_000) as { pages: unknown[]; truncatedArrays: Record<string, string> };
      expect(modelView.truncatedArrays.pages).toBe(`showing ${modelView.pages.length} of 5000 items`);

      const topPersisted = capToolOutput(output.pages, 40_000);
      const topModelView = capToolOutput(topPersisted, 4_000) as unknown[];
      expect(topModelView[topModelView.length - 1]).toBe(`[truncated: showing ${topModelView.length - 1} of 5000 items]`);
      expect(topModelView.filter((item) => typeof item === 'string')).toHaveLength(1);
    });

    it('keeps the note when a cut top-level array is re-capped just below its size', () => {
      const output = Array.from({ length: 1_000 }, (_, i) => ({ id: `p${i}`, title: `Page ${i}` }));
      const once = capToolOutput(output, 20_000) as unknown[];
      const onceSize = size(once);
      for (let budget = onceSize - 1; budget > onceSize - 60; budget--) {
        const again = capToolOutput(once, budget) as unknown[];
        expect(again[again.length - 1]).toMatch(/^\[truncated: showing \d+ of 1000 items\]$/);
      }
    });

    it('does not count an earlier overflow entry as a list on re-cap', () => {
      const output: Record<string, unknown> = {};
      for (let i = 0; i < 15; i++) output[`k${i}`] = Array.from({ length: 200 }, (_, j) => j);
      const once = capToolOutput(output, 6_000) as { truncatedArrays: Record<string, string> };
      expect(once.truncatedArrays['…']).toBe('5 more lists shortened');
      const again = capToolOutput(once, 3_000) as { truncatedArrays: Record<string, string> };
      expect(again.truncatedArrays['…']).toBe('5 more lists shortened');
    });

    it('caps a top-level array output without changing its type', () => {
      const output = ['x'.repeat(10_000), 'y'.repeat(10)];
      const capped = capToolOutput(output, 1_000) as string[];
      expect(Array.isArray(capped)).toBe(true);
      expect(size(capped)).toBeLessThanOrEqual(1_000);
      expect(capped[0]).toContain('[truncated:');
      expect(capped[1]).toBe('y'.repeat(10));
    });

    it('falls back to a preview stub only when structure alone exceeds the budget', () => {
      const output: Record<string, number> = {};
      for (let i = 0; i < 2_000; i++) output[`key_${i}`] = i;
      const capped = capToolOutput(output, 500) as Record<string, unknown>;
      expect(size(capped)).toBeLessThanOrEqual(500);
      expect(capped.truncated).toBe(true);
      expect(capped.originalChars).toBe(size(output));
      expect(typeof capped.preview).toBe('string');
    });

    it('keeps a boolean success flag on the preview stub', () => {
      const output: Record<string, unknown> = { success: false };
      for (let i = 0; i < 2_000; i++) output[`key_${i}`] = i;
      const capped = capToolOutput(output, 500) as Record<string, unknown>;
      expect(capped.success).toBe(false);
    });

    it('does not mutate its input', () => {
      const output = { content: 'x'.repeat(5_000), nested: { text: 'y'.repeat(5_000) } };
      const snapshot = JSON.parse(JSON.stringify(output));
      capToolOutput(output, 500);
      expect(output).toEqual(snapshot);
    });
  });

  describe('already-truncated input', () => {
    it('is stable: capping a capped object again at the same budget changes nothing', () => {
      const output = { content: 'x'.repeat(50_000), title: 'T' };
      const once = capToolOutput(output, 2_000);
      expect(capToolOutput(once, 2_000)).toBe(once);
    });

    it('is stable for strings', () => {
      const once = capToolOutput('x'.repeat(50_000), 2_000);
      expect(capToolOutput(once, 2_000)).toBe(once);
    });

    it('keeps the first originalChars when a capped object is capped again tighter', () => {
      const output = { content: 'x'.repeat(50_000), title: 'T' };
      const persisted = capToolOutput(output, 20_000);
      const modelView = capToolOutput(persisted, 2_000) as Record<string, unknown>;
      expect(size(modelView)).toBeLessThanOrEqual(2_000);
      expect(modelView.originalChars).toBe(size(output));
    });

    it('keeps the first original length when a capped string is capped again tighter', () => {
      const persisted = capToolOutput('x'.repeat(50_000), 20_000);
      const modelView = capToolOutput(persisted, 2_000) as string;
      expect(size(modelView)).toBeLessThanOrEqual(2_000);
      expect(modelView).toContain('of 50000 chars');
      // One marker, not a marker inside a marker.
      expect(modelView.match(/\[truncated:/g)).toHaveLength(1);
    });

    it('keeps the first original length on a nested leaf capped twice', () => {
      const persisted = capToolOutput({ content: 'x'.repeat(50_000) }, 20_000);
      const modelView = capToolOutput(persisted, 2_000) as { content: string };
      expect(modelView.content).toContain('of 50000 chars');
      expect(modelView.content.match(/\[truncated:/g)).toHaveLength(1);
    });
  });

  describe('media outputs', () => {
    const base64 = 'A'.repeat(200_000);

    it('neither counts nor truncates base64 image bytes (read_page visual result)', () => {
      const output = {
        success: true,
        type: 'visual_content_delivered',
        pageId: 'p1',
        title: 'scan.png',
        mimeType: 'image/jpeg',
        originalMimeType: 'image/png',
        imageBase64: base64,
        message: 'Image delivered',
      };
      expect(capToolOutput(output, 1_000)).toBe(output);
    });

    it('leaves media parts intact while capping text siblings', () => {
      const output = {
        success: true,
        type: 'visual_parts_delivered',
        parts: [
          { kind: 'file', mediaType: 'application/pdf', data: base64, filename: 'a.pdf' },
          { kind: 'image', mediaType: 'image/jpeg', data: base64, pdfPage: 1 },
        ],
        message: 'm'.repeat(5_000),
      };
      const capped = capToolOutput(output, 1_000) as typeof output;
      expect(capped.parts[0].data).toBe(base64);
      expect(capped.parts[1].data).toBe(base64);
      expect(capped.parts).toHaveLength(2);
      expect(capped.message).toContain('[truncated:');
      expect(size(capped)).toBeLessThanOrEqual(1_000);
    });

    it('leaves AI SDK content-type media items intact', () => {
      const output = {
        type: 'content',
        value: [
          { type: 'text', text: 'Page 1:' },
          { type: 'image-data', data: base64, mediaType: 'image/png' },
        ],
      };
      expect(capToolOutput(output, 200)).toBe(output);
    });

    it('leaves base64 data URLs intact', () => {
      const output = { url: `data:image/png;base64,${base64}`, note: 'ok' };
      expect(capToolOutput(output, 200)).toBe(output);
    });

    it.each([
      ['application/xml'],
      ['application/json; charset=utf-8'],
      ['image/svg+xml'],
      ['application/javascript'],
    ])('caps text carried as %s, which is not binary media', (mimeType) => {
      const output = { mimeType, data: '<x>'.repeat(5_000) };
      const capped = capToolOutput(output, 1_000) as typeof output;
      expect(capped.data).toContain('[truncated:');
      expect(size(capped)).toBeLessThanOrEqual(1_000);
    });

    it('caps a data field beside a binary media type when the value is not base64', () => {
      const output = { mediaType: 'image/png', data: 'not base64 at all, just prose. '.repeat(500) };
      const capped = capToolOutput(output, 1_000) as typeof output;
      expect(capped.data).toContain('[truncated:');
    });

    it('caps a string that only looks like a data URL', () => {
      const output = { url: `data:image/png;base64,${'this is prose, not base64 '.repeat(500)}` };
      const capped = capToolOutput(output, 1_000) as typeof output;
      expect(capped.url).toContain('[truncated:');
    });

    it('caps a value with base64 at both ends and text in the middle', () => {
      const output = { out: `data:image/png;base64,${'A'.repeat(300)}${'plain text secret middle '.repeat(20_000)}${'B'.repeat(100)}` };
      const capped = capToolOutput(output, 1_000) as typeof output;
      expect(size(capped)).toBeLessThanOrEqual(1_000);
      expect(capped.out).toContain('[truncated:');

      const field = { mimeType: 'image/png', data: `${'A'.repeat(300)}${'text in the middle '.repeat(20_000)}${'B'.repeat(100)}` };
      expect((capToolOutput(field, 1_000) as typeof field).data).toContain('[truncated:');
    });

    it('rejects a near-base64 value in linear time (no catastrophic backtracking)', () => {
      const hostile = { url: `data:image/png;base64,${'\n'.repeat(100_000)}!` };
      const field = { mimeType: 'image/png', data: `${'\r\n'.repeat(50_000)}!` };
      const started = performance.now();
      const cappedUrl = capToolOutput(hostile, 1_000) as typeof hostile;
      const cappedField = capToolOutput(field, 1_000) as typeof field;
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(cappedUrl.url).toContain('[truncated:');
      expect(cappedField.data).toContain('[truncated:');
    });

    it.each([
      ['QUJD\r\nQUJD=='],
      ['QUJD=\n'],
      ['QUJD==\r\n'],
    ])('treats line-wrapped, padded base64 ending %j as media', (tail) => {
      const output = { mimeType: 'image/png', data: 'QUJD'.repeat(2_000) + tail };
      expect(capToolOutput(output, 100)).toBe(output);
    });

    it('treats base64 with a space in it as text', () => {
      const output = { mimeType: 'image/png', data: `${'QUJD'.repeat(2_000)} QU JD` };
      expect((capToolOutput(output, 1_000) as typeof output).data).toContain('[truncated:');
    });

    it('does not overflow the stack on a data URL with millions of header params', () => {
      const output = { title: 't', content: `data:image/png${';a='.repeat(3_000_000)}base64,QQ==` };
      let capped: unknown;
      expect(() => {
        capped = capToolOutput(output, 256 * 1024);
      }).not.toThrow();
      expect(size(capped)).toBeLessThanOrEqual(256 * 1024);
    });

    it('caps prose hidden in a data URL header parameter', () => {
      const output = {
        content: `data:text/plain;note=${'The quick brown fox jumps over the lazy dog. '.repeat(20_000)};base64,QQ==`,
      };
      const capped = capToolOutput(output, 256 * 1024) as typeof output;
      expect(size(capped)).toBeLessThanOrEqual(256 * 1024);
      expect(capped.content).toContain('[truncated:');
    });

    it('reads the base64 marker case-insensitively, as the scheme is', () => {
      const output = { url: `data:image/png;BASE64,${'QUJD'.repeat(50_000)}` };
      expect(capToolOutput(output, 200)).toBe(output);
    });

    it('finds the base64 marker at the right place when a header holds İ (lowercases to 2 chars)', () => {
      const output = { url: `data:image/png;name=İstanbul.png;base64,${'QUJD'.repeat(50_000)}` };
      expect(capToolOutput(output, 200)).toBe(output);
    });

    it('treats a data URL with more than 16 header params as text', () => {
      const output = { url: `data:image/png${';a=b'.repeat(17)};base64,${'QUJD'.repeat(50_000)}` };
      expect((capToolOutput(output, 2_000) as typeof output).url).toContain('[truncated:');
    });

    it('still treats a real data URL with header params as media', () => {
      const output = { url: `data:image/png;charset=binary;name=scan.png;base64,${'QUJD'.repeat(50_000)}==` };
      expect(capToolOutput(output, 200)).toBe(output);
    });

    it('keeps media bytes out of the preview stub', () => {
      const output: Record<string, unknown> = { mimeType: 'image/png', imageBase64: base64 };
      for (let i = 0; i < 2_000; i++) output[`key_${i}`] = i;
      const capped = capToolOutput(output, 2_000) as { preview: string };
      expect(capped.preview).not.toContain('AAAAAAAAAA');
      expect(capped.preview).toContain('key_0');
    });

    it('still caps text-typed data fields', () => {
      const output = { mimeType: 'text/plain', data: 't'.repeat(10_000) };
      const capped = capToolOutput(output, 1_000) as typeof output;
      expect(capped.data).toContain('[truncated:');
    });
  });
});

describe('measureToolOutputChars', () => {
  it('is the JSON length of the output', () => {
    expect(measureToolOutputChars({ a: 'b' })).toBe(JSON.stringify({ a: 'b' }).length);
    expect(measureToolOutputChars('abc')).toBe(5);
  });

  it('is 0 for undefined', () => {
    expect(measureToolOutputChars(undefined)).toBe(0);
  });

  it('excludes media bytes', () => {
    const withMedia = { mimeType: 'image/png', imageBase64: 'A'.repeat(1_000) };
    expect(measureToolOutputChars(withMedia)).toBe(
      JSON.stringify({ mimeType: 'image/png', imageBase64: '' }).length,
    );
  });
});
