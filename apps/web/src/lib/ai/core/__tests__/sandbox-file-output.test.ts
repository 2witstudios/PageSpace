import { describe, it, expect } from 'vitest';
import {
  dropSandboxImage,
  isSandboxImageOutput,
  toModelOutputForEnvApproval,
  toModelOutputForSandboxFile,
} from '../sandbox-file-output';
import { finishModelRequest } from '../context-assembly';
import { envApprovalTools } from '../../tools/env-approval-tools';
import { capToolPartOutputs } from '../persisted-tool-output';
import { extractToolResults } from '../message-utils';
import { extractToolCallsFromSteps } from '../../openai-api/extract-tool-calls-from-steps';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAFElEQVR4nGM8ISfHAAZMEIqBgQEAEy4BCM4gtFgAAAAASUVORK5CYII=';
const image = {
  success: true, type: 'sandbox_image', path: 'out/shot.png', mediaType: 'image/png', width: 3, height: 2, sizeBytes: 77,
  message: 'out/shot.png is an image (image/png, 3x2 px, 77 bytes).', imageBase64: PNG, environment: { id: 'env1', label: 'Build box' },
};
const approved = (contentB64: string, truncated = false) =>
  ({ challengeId: 'ch_1', outcome: 'allowed', scope: 'once', read: { found: true, contentB64, truncated } });

describe('toModelOutputForSandboxFile', () => {
  it('sends an image as one image part, and never its bytes as text', () => {
    const { type, value } = toModelOutputForSandboxFile(image) as { type: string; value: Array<{ type: string; text?: string }> };
    expect(type).toBe('content');
    expect(value).toHaveLength(2);
    expect(value[1]).toEqual({ type: 'image-data', data: PNG, mediaType: 'image/png' });
    expect(value[0].text).not.toContain(PNG);
    expect(value[0].text).toContain('out/shot.png');
    expect(value[0].text).toContain('Build box');
    expect(value[0].text).toMatch(/untrusted/i);
  });

  it('gives every other result exactly what the SDK would', () => {
    expect(toModelOutputForSandboxFile({ success: true, content: 'x' })).toEqual({ type: 'json', value: { success: true, content: 'x' } });
    expect(toModelOutputForSandboxFile('plain')).toEqual({ type: 'text', value: 'plain' });
    expect(toModelOutputForSandboxFile(undefined)).toEqual({ type: 'json', value: null });
  });

  it('does not take a type it does not send, or an oversized payload, for an image', () => {
    expect(isSandboxImageOutput({ ...image, mediaType: 'image/svg+xml' })).toBe(false);
    expect(isSandboxImageOutput({ ...image, imageBase64: 'A'.repeat(5_000_004) })).toBe(false);
    expect(isSandboxImageOutput({ ...image, imageBase64: undefined })).toBe(false);
  });
});

describe('a saved image result', () => {
  const part = { type: 'tool-readFile', toolCallId: 'c1', state: 'output-available', input: { path: 'out/shot.png' }, output: image };
  const nested = { ...part, type: 'tool-execute_tool', toolCallId: 'c2' };

  it('keeps what the image was, not its bytes, in every stored copy', () => {
    const message = { id: 'm1', role: 'assistant', parts: [part, nested] } as never;
    const stored = [
      capToolPartOutputs(message),
      extractToolResults(message),
      extractToolCallsFromSteps([{ toolCalls: [], toolResults: [{ toolCallId: 'c1', toolName: 'readFile', output: image }] }]),
    ];
    for (const copy of stored) {
      const text = JSON.stringify(copy);
      expect(text).not.toContain(PNG);
      expect(text).toContain('out/shot.png');
      expect(text).toMatch(/readFile again/);
    }
  });

  it('leaves other results alone', () => {
    const other = { success: true, imageBase64: PNG, mediaType: 'image/png' };
    expect(dropSandboxImage(other, 'gone')).toBe(other);
  });
});

describe('toModelOutputForEnvApproval', () => {
  const json = (output: unknown, canSeeImages = true) =>
    (toModelOutputForEnvApproval(output, canSeeImages) as { type: string; value: { read?: Record<string, unknown> } });

  it('gives a read text file as text, not base64', () => {
    const out = json(approved(Buffer.from('Привет').toString('base64')));
    expect(out).toMatchObject({ type: 'json', value: { outcome: 'allowed', read: { found: true, content: 'Привет', truncated: false } } });
    expect(out.value.read).not.toHaveProperty('contentB64');
  });

  it('says PageSpace shortened a text file cut by the approval bridge', () => {
    expect(json(approved(Buffer.from('start').toString('base64'), true)).value.read).toMatchObject({ content: 'start', truncated: true, notice: expect.stringMatching(/PageSpace shortened/) });
  });

  it('shows a whole image to a model that sees images', () => {
    const out = toModelOutputForEnvApproval(approved(PNG), true) as { type: string; value: Array<Record<string, unknown>> };
    expect(out.type).toBe('content');
    expect(out.value[1]).toEqual({ type: 'image-data', data: PNG, mediaType: 'image/png' });
    expect(JSON.stringify(out.value[0])).not.toContain(PNG);
  });

  it.each([
    ['a model that sees no images', approved(PNG), false, /cannot be shown/],
    ['an image cut by the bridge', approved(PNG.slice(0, 80), true), true, /PageSpace shortened/],
    ['another binary', approved(Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(40, 0x9c)]).toString('base64')), true, /archive/],
  ])('gives %s a description and no bytes', (_label, output, canSee, message) => {
    const out = json(output, canSee);
    expect(out.type).toBe('json');
    expect(out.value.read).toMatchObject({ found: true, message: expect.stringMatching(message) });
    expect(JSON.stringify(out)).not.toContain(output.read.contentB64);
    expect(JSON.stringify(out)).not.toMatch(/ask the owner|came back/i);
  });

  it('leaves every other answer as it was', () => {
    for (const output of [{ challengeId: 'c', outcome: 'denied' }, { challengeId: 'c', outcome: 'allowed', stdout: 'hi', exitCode: 0 }, { challengeId: 'c', outcome: 'allowed', read: { found: false } }]) {
      expect(toModelOutputForEnvApproval(output, true)).toEqual({ type: 'json', value: output });
    }
  });
});

describe('finishModelRequest: an approved read when request_env_approval is not in the turn\'s tools', () => {
  const history = (contentB64: string) => ({
    summaryText: null, stableBoundaryIndex: 0,
    messages: [{ id: 'a', role: 'assistant', parts: [{ type: 'tool-request_env_approval', toolCallId: 'c', state: 'output-available', input: { challengeId: 'ch_1' }, output: approved(contentB64) }] }],
  }) as never;

  it('describes an image, gives text as text, and never sends base64', async () => {
    const image = JSON.stringify(await finishModelRequest({ prepared: history(PNG), tools: {} }));
    expect(image).not.toContain(PNG);
    expect(image).toMatch(/image\/png/);
    const text = JSON.stringify(await finishModelRequest({ prepared: history(Buffer.from('Привет').toString('base64')), tools: {} }));
    expect(text).toContain('Привет');
    expect(text).not.toContain('contentB64');
  });

  it('still shows the image when the tool is there', async () => {
    expect(JSON.stringify(await finishModelRequest({ prepared: history(PNG), tools: envApprovalTools }))).toContain('image-data');
  });
});
