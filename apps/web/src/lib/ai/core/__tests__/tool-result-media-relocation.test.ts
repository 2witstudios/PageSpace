/**
 * The prompt rewrite for a provider whose tool messages take text only (Z.ai's
 * OpenAPI: Tool Message `content` is `oneOf: [string]`; images and files are
 * accepted in User Message `content[]` only). Media leaves the tool result and
 * travels in a user message right after the run of tool messages.
 */
import { describe, it, expect } from 'vitest';
import type { LanguageModelMiddleware } from 'ai';
import {
  relocateToolResultMedia,
  stripToolResultMedia,
  hasToolResultMedia,
  MEDIA_ATTACHED_NOTE,
  MEDIA_REFUSED_NOTE,
  mediaUserMessageLabel,
} from '../tool-result-media-relocation';

type CallOptions = Parameters<NonNullable<LanguageModelMiddleware['transformParams']>>[0]['params'];
type Prompt = CallOptions['prompt'];

type PromptItem = Prompt[number];

const PNG = 'iVBORw0KGgoAAAANSUhEUg==';
const PDF = 'JVBERi0xLjQK';

function user(text: string): PromptItem {
  return { role: 'user', content: [{ type: 'text', text }] } as PromptItem;
}

function call(id: string, name: string): PromptItem {
  return { role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName: name, input: {} }] } as unknown as PromptItem;
}

/**
 * A tool result whose `content` output carries text plus the given media parts, in
 * the shape a tool's toModelOutput returns (read-page-vision-output.ts) and the
 * SDK passes through to the language model: `image-data` for images, `file-data` for files.
 */
function result(id: string, name: string, media: Array<{ mediaType: string; data: string; filename?: string }>): PromptItem {
  const value: unknown[] = [{ type: 'text', text: `${name} returned:` }];
  for (const part of media) {
    if (part.mediaType === 'application/pdf') {
      value.push({ type: 'file-data', data: part.data, mediaType: part.mediaType, ...(part.filename ? { filename: part.filename } : {}) });
    } else {
      value.push({ type: 'image-data', data: part.data, mediaType: part.mediaType });
    }
  }
  return {
    role: 'tool',
    content: [{ type: 'tool-result', toolCallId: id, toolName: name, output: { type: 'content', value } }],
  } as unknown as PromptItem;
}

function jsonResult(id: string, name: string, value: unknown): PromptItem {
  return { role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName: name, output: { type: 'json', value } }] } as unknown as PromptItem;
}

const toolResultOf = (item: PromptItem) => (item as { content: Array<{ output: { type: string; value: unknown } }> }).content[0].output;
const filePartsOf = (item: PromptItem) => (item as { content: Array<{ type: string }> }).content.filter((part) => part.type === 'file');

describe('relocateToolResultMedia', () => {
  it('moves an image out of the tool result into a user message after it, labelled with the tool', () => {
    const prompt: Prompt = [user('look'), call('t1', 'read_page'), result('t1', 'read_page', [{ mediaType: 'image/png', data: PNG }])];

    const moved = relocateToolResultMedia(prompt);

    expect(moved).toHaveLength(4);
    expect(moved[0]).toBe(prompt[0]);
    expect(moved[1]).toBe(prompt[1]);
    expect(toolResultOf(moved[2])).toEqual({
      type: 'content',
      value: [{ type: 'text', text: 'read_page returned:' }, { type: 'text', text: MEDIA_ATTACHED_NOTE }],
    });
    expect(moved[3]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: mediaUserMessageLabel(['read_page']) }, { type: 'file', mediaType: 'image/png', data: PNG }],
    });
  });

  it('keeps a PDF as a file part with its filename', () => {
    const prompt: Prompt = [call('t1', 'read_page'), result('t1', 'read_page', [{ mediaType: 'application/pdf', data: PDF, filename: 'Exhibits.pdf' }])];

    const moved = relocateToolResultMedia(prompt);

    expect(moved[2]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: mediaUserMessageLabel(['read_page']) }, { type: 'file', mediaType: 'application/pdf', data: PDF, filename: 'Exhibits.pdf' }],
    });
  });

  it('emits ONE user message after a run of tool messages, naming every tool that returned media', () => {
    const prompt: Prompt = [
      call('t1', 'read_page'), call('t2', 'browser_screenshot'),
      result('t1', 'read_page', [{ mediaType: 'image/jpeg', data: 'AAA' }]),
      jsonResult('t9', 'list_pages', { ok: true }),
      result('t2', 'browser_screenshot', [{ mediaType: 'image/png', data: 'BBB' }]),
      user('thanks'),
    ];

    const moved = relocateToolResultMedia(prompt);

    expect(moved.map((m) => m.role)).toEqual(['assistant', 'assistant', 'tool', 'tool', 'tool', 'user', 'user']);
    expect(moved[5]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: mediaUserMessageLabel(['read_page', 'browser_screenshot']) },
        { type: 'file', mediaType: 'image/jpeg', data: 'AAA' },
        { type: 'file', mediaType: 'image/png', data: 'BBB' },
      ],
    });
    expect(moved[6]).toBe(prompt[5]);
    // The text-only result between them is the same object, untouched.
    expect(moved[3]).toBe(prompt[3]);
  });

  it('returns the same prompt when no tool result carries media', () => {
    const prompt: Prompt = [user('hi'), call('t1', 'list_pages'), jsonResult('t1', 'list_pages', { ok: true })];
    expect(relocateToolResultMedia(prompt)).toBe(prompt);
  });

  it('leaves media in user messages alone', () => {
    const prompt: Prompt = [user('hi'), { role: 'user', content: [{ type: 'file', mediaType: 'image/png', data: PNG }] } as unknown as PromptItem];
    expect(relocateToolResultMedia(prompt)).toBe(prompt);
    expect(hasToolResultMedia(prompt)).toBe(false);
  });
});

describe('hasToolResultMedia', () => {
  it('is true only for tool results with file parts', () => {
    expect(hasToolResultMedia([result('t1', 'read_page', [{ mediaType: 'image/png', data: PNG }])] as unknown as Prompt)).toBe(true);
    expect(hasToolResultMedia([jsonResult('t1', 'list_pages', {})] as unknown as Prompt)).toBe(false);
  });
});

describe('stripToolResultMedia', () => {
  it('removes the file parts, keeps the text and says why, without inserting a user message', () => {
    const prompt: Prompt = [user('look'), call('t1', 'read_page'), result('t1', 'read_page', [{ mediaType: 'image/png', data: PNG }])];

    const stripped = stripToolResultMedia(prompt);

    expect(stripped).toHaveLength(3);
    expect(toolResultOf(stripped[2])).toEqual({
      type: 'content',
      value: [{ type: 'text', text: 'read_page returned:' }, { type: 'text', text: MEDIA_REFUSED_NOTE }],
    });
    expect(JSON.stringify(stripped)).not.toContain(PNG);
  });

  it('returns the same prompt when there is nothing to strip', () => {
    const prompt: Prompt = [jsonResult('t1', 'list_pages', { ok: true })];
    expect(stripToolResultMedia(prompt)).toBe(prompt);
  });
});
