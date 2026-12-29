import { describe, expect, it } from 'vitest';
import { HeadTailSample, SAMPLE_BLOCK_BYTES, joinSample } from '../head-tail-sample';
import { detectContentTypeFromBytes } from '../content-detector';
import { isAllowedContentType } from '../processing-pipeline';
import { buildDocx } from './build-docx';
import modelConfig from '../../../assets/magika/standard_v3_3/config.min.json';

/** Deterministic bytes that differ everywhere, so a sample of the wrong place shows. */
function noise(length: number, seed = 1): Buffer {
  let state = seed;
  return Buffer.from(Array.from({ length }, () => (state = (state * 1103515245 + 12345) & 0x7fffffff) >> 16 & 0xff));
}

function sampleOf(bytes: Buffer, chunkSize: number): Buffer {
  const sample = new HeadTailSample();
  for (let at = 0; at < bytes.length; at += chunkSize) sample.add(bytes.subarray(at, at + chunkSize));
  expect(sample.size).toBe(bytes.length);
  return sample.bytes();
}

describe('HeadTailSample', () => {
  const B = SAMPLE_BLOCK_BYTES;

  it.each([0, 1, B - 1, B, B + 1, 2 * B - 1, 2 * B])('given %i bytes, keeps the whole file', (length) => {
    const file = noise(length);
    for (const chunkSize of [1000, B, 100_000]) expect(sampleOf(file, chunkSize).equals(file)).toBe(true);
  });

  it.each([2 * B + 1, 3 * B, 50_000])('given %i bytes, keeps the first and last blocks', (length) => {
    const file = noise(length);
    const ends = Buffer.concat([file.subarray(0, B), file.subarray(length - B)]);
    for (const chunkSize of [7, 1000, B, B + 1, 100_000]) expect(sampleOf(file, chunkSize).equals(ends)).toBe(true);
  });

  it('joins two range reads the same way', () => {
    for (const length of [1, B, B + 5, 2 * B, 20_000]) {
      const file = noise(length);
      const joined = joinSample(file.subarray(0, B), file.subarray(Math.max(0, length - B)), length);
      expect(joined.equals(sampleOf(file, 1000))).toBe(true);
    }
  });
});

describe('detecting a type from the sample', () => {
  it('samples what the model reads', () => {
    // If a new model reads elsewhere in the file, the sample has to follow it.
    expect(modelConfig).toMatchObject({ block_size: SAMPLE_BLOCK_BYTES, mid_size: 0, use_inputs_at_offsets: false });
  });

  const line = (text: string, count: number) => Array.from({ length: count }, (_, i) => text.replaceAll('#', String(i))).join('\n');
  const png = Buffer.concat([
    Buffer.from('89504e470d0a1a0a0000000d49484452000003e8000003e80802000000', 'hex'),
    noise(60_000),
    Buffer.from('0000000049454e44ae426082', 'hex'),
  ]);
  // A complete ELF64 header and program header: without them Magika sees noise.
  const elfHeader = Buffer.alloc(120);
  Buffer.from('7f454c46020101', 'hex').copy(elfHeader);
  elfHeader.writeUInt16LE(2, 16);
  elfHeader.writeUInt16LE(0x3e, 18);
  elfHeader.writeUInt32LE(1, 20);
  elfHeader.writeBigUInt64LE(0x400078n, 24);
  elfHeader.writeBigUInt64LE(64n, 32);
  elfHeader.writeUInt16LE(64, 52);
  elfHeader.writeUInt16LE(56, 54);
  elfHeader.writeUInt16LE(1, 56);
  elfHeader.writeUInt32LE(1, 64);
  elfHeader.writeUInt32LE(5, 68);
  elfHeader.writeBigUInt64LE(0x400000n, 80);
  elfHeader.writeBigUInt64LE(0x400000n, 88);
  elfHeader.writeBigUInt64LE(60_120n, 96);
  elfHeader.writeBigUInt64LE(60_120n, 104);
  elfHeader.writeBigUInt64LE(0x200000n, 112);
  // The byte pattern content-detector.test.ts uses for compiled code.
  let state = 0x5eedbee5;
  const code = Buffer.from(Array.from({ length: 60_000 }, () => (state = (state * 1103515245 + 12345) & 0x7fffffff) & 0xff));
  const elf = Buffer.concat([elfHeader, code]);
  const mp4 = Buffer.concat([Buffer.from('00000020667479706d703432000000006d7034326d70343169736f6d61766331', 'hex'), noise(60_000, 3)]);

  const files: Array<[string, Buffer]> = [
    ['png', png],
    ['mp4', mp4],
    ['pdf', Buffer.from(`%PDF-1.4\n${line('# 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj', 600)}\ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n180\n%%EOF\n`)],
    ['docx', buildDocx(Array.from({ length: 2000 }, (_, i) => `Paragraph ${i} ${noise(12, i + 1).toString('hex')}`))],
    ['csv', Buffer.from(`id,name,amount\n${line('#,Person #,#.50', 2000)}`)],
    ['plain text', Buffer.from(line('Line # of an ordinary letter that goes on for a while.', 800))],
    ['elf', elf],
    ['html', Buffer.from(`<!DOCTYPE html><html><head><title>x</title></head><body>${line('<p>Paragraph #</p>', 1500)}<script>alert(1)</script></body></html>`)],
    ['svg', Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${line('<circle cx="#" cy="#" r="4"/>', 1000)}</svg>`)],
    ['javascript', Buffer.from(line('export function f#(a, b) { const c = a + b; return c * #; }', 500))],
    ['python', Buffer.from(`import os\nimport sys\n\n${line('def f#(a):\n    """Doc."""\n    return os.path.join(a, "#")\n', 400)}`)],
    ['shell', Buffer.from(`#!/bin/bash\nset -euo pipefail\n${line('if [ -f "$HOME/#" ]; then echo "found #"; fi', 500)}`)],
    ['text with whitespace at both ends', Buffer.concat([Buffer.alloc(5000, ' '), Buffer.from(line('<p>#</p>', 2000)), Buffer.alloc(5000, '\n')])],
  ];

  it.each(files)('%s: is the same as from the whole file', async (_name, file) => {
    expect(file.length).toBeGreaterThan(2 * SAMPLE_BLOCK_BYTES);
    const whole = await detectContentTypeFromBytes(file);
    const sampled = await detectContentTypeFromBytes(sampleOf(file, 1500));
    expect(whole.source).toBe('magika');
    expect(sampled).toEqual(whole);
  }, 20_000);

  it.each(['elf', 'html', 'svg', 'javascript', 'python', 'shell'])('still refuses %s', async (name) => {
    const file = files.find(([label]) => label === name)![1];
    const detected = await detectContentTypeFromBytes(sampleOf(file, 1500));
    expect(isAllowedContentType(detected)).toBe(false);
  }, 20_000);
});
