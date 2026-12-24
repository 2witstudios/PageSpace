import { describe, it, expect } from 'vitest';
import { classifyApprovedRead, isShowableApprovedImage } from '../approved-read';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAFElEQVR4nGM8ISfHAAZMEIqBgQEAEy4BCM4gtFgAAAAASUVORK5CYII=';
const answer = (contentB64: string, truncated = false) =>
  ({ challengeId: 'ch_1', outcome: 'allowed', scope: 'once', read: { found: true, contentB64, truncated } });

describe('classifyApprovedRead', () => {
  it('reads text and images from their bytes', () => {
    expect(classifyApprovedRead(answer(Buffer.from('日本').toString('base64')))).toMatchObject({ sizeBytes: 6, truncated: false, content: { kind: 'text', text: '日本' } });
    expect(classifyApprovedRead(answer(PNG))).toMatchObject({ content: { kind: 'image', mediaType: 'image/png', width: 3 } });
  });

  it('a cut in the middle of a character still leaves text', () => {
    const cut = Buffer.from('日本語').subarray(0, 8).toString('base64');
    expect(classifyApprovedRead(answer(cut, true))).toMatchObject({ truncated: true, content: { kind: 'text', text: '日本' } });
    // Not cut by the bridge: the file itself ends mid-character, so it is not UTF-8.
    expect(classifyApprovedRead(answer(cut, false))).toMatchObject({ content: { kind: 'binary' } });
  });

  it('is null for anything that is not a completed read', () => {
    for (const output of [null, 'x', { outcome: 'allowed' }, { ...answer(PNG), outcome: 'denied' }, { outcome: 'allowed', read: { found: false } }, answer('not base64!')]) {
      expect(classifyApprovedRead(output)).toBeNull();
    }
  });
});

describe('isShowableApprovedImage', () => {
  it('is true only for a whole image within the limits', () => {
    expect(isShowableApprovedImage(answer(PNG))).toBe(true);
    expect(isShowableApprovedImage(answer(PNG, true))).toBe(false);
    expect(isShowableApprovedImage(answer(Buffer.from('GIF89a text').toString('base64')))).toBe(false);
    const huge = Buffer.from(PNG, 'base64');
    huge.writeUInt32BE(6000, 16);
    expect(isShowableApprovedImage(answer(huge.toString('base64')))).toBe(false);
  });
});
