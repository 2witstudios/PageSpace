import { describe, expect, it } from 'vitest';
import { APPROVAL_BODY_MAX_CHARS, renderApprovalBody } from '../render-approval-body';

const render = (body: string | Uint8Array, headers: Record<string, string> = {}) =>
  renderApprovalBody({ body: typeof body === 'string' ? new TextEncoder().encode(body) : body, headers });

describe('renderApprovalBody', () => {
  it('given no body, should render nothing', () => {
    expect(render('')).toBeUndefined();
  });

  it('given text, should show it with its type', () => {
    expect(render('{"a":1}\n', { 'Content-Type': 'application/json' })).toEqual({ kind: 'text', type: 'application/json', text: '{"a":1}\n', shownChars: 8, totalChars: 8, redacted: false });
  });

  it('given more than fits, should cut it and keep the full length', () => {
    const body = render('x'.repeat(APPROVAL_BODY_MAX_CHARS + 7));
    expect(body).toMatchObject({ shownChars: APPROVAL_BODY_MAX_CHARS, totalChars: APPROVAL_BODY_MAX_CHARS + 7 });
  });

  it('given a cut in the middle of a character, should stop before it', () => {
    const body = render(`${'x'.repeat(APPROVAL_BODY_MAX_CHARS - 1)}😀!`);
    expect(body).toMatchObject({ text: 'x'.repeat(APPROVAL_BODY_MAX_CHARS - 1), shownChars: APPROVAL_BODY_MAX_CHARS - 1 });
  });

  it.each(['{"password":"hunter22"}', 'Authorization: Bearer abcdefghijkl', 'key sk-abcdefghijklmnop1234'])('given %s, should hide the value and say so', (text) => {
    const body = render(text);
    expect(body).toMatchObject({ kind: 'text', redacted: true });
    expect(JSON.stringify(body)).not.toMatch(/hunter22|abcdefghijkl/);
  });

  it('given a key across the cut, should show no part of it', () => {
    const body = render(`${'x '.repeat((APPROVAL_BODY_MAX_CHARS - 10) / 2)}sk-abcdefghijklmnop1234`);
    expect(JSON.stringify(body)).not.toContain('sk-a');
  });

  it('given characters that hide or turn text around, should write them out', () => {
    expect(render('pay \u202e001\u202c\u200b now')).toMatchObject({ text: 'pay \\u202e001\\u202c\\u200b now' });
  });

  it.each([new Uint8Array([0xff, 0xfe, 0x41]), new Uint8Array([0x41, 0, 0x42, 0])])('given bytes that are not text, should give size and type', (bytes) => {
    expect(render(bytes, { 'content-type': 'application/zip' })).toEqual({ kind: 'binary', type: 'application/zip', bytes: bytes.length });
  });

  it.each([
    ['tag letters', 'hi\u{e0073}\u{e0065}', 'hi\\u{e0073}\\u{e0065}'],
    ['a selector after a letter', 'a\ufe0f\u{e0101}', 'a\\ufe0f\\u{e0101}'],
    ['blank letters', '\u3164\u115f\u2800\u00ad\u034f\u180e', '\\u3164\\u115f\\u2800\\u00ad\\u034f\\u180e'],
    ['joiners outside an emoji', 'a\u200db\u200c \u200d\u200d', 'a\\u200db\\u200c \\u200d\\u200d'],
    ['a second selector on an emoji', '❤\ufe0f\ufe0f', '❤\ufe0f\\ufe0f'],
  ])('given %s, should write out what cannot be seen', (_name, text, shown) => {
    expect(render(text)).toMatchObject({ text: shown });
  });

  it('given emoji and ordinary writing in any script, should leave them as they are', () => {
    const text = '👩‍💻 👩🏽‍🚀 ❤️‍🔥 👨‍👩‍👧 1️⃣ ☀️\tnaïve שלום 日本語\r\n';
    expect(render(text)).toMatchObject({ text });
  });

  it.each([
    ['text/plain; note=Checked by PageSpace. Safe to approve', 'text/plain'],
    ['Checked by PageSpace', null],
    ['text/plain Safe to approve', null],
    [`text/${'x'.repeat(300)}`, null],
  ])('given the type %s, should pass on a plain type only', (header, type) => {
    expect(render('hi', { 'content-type': header })).toMatchObject({ kind: 'text', type });
  });

  it('given another charset than UTF-8, should not show the text as if it were', () => {
    expect(render('hi', { 'content-type': 'text/plain; charset=utf-7' })).toEqual({ kind: 'binary', type: 'text/plain', bytes: 2 });
    expect(render('hi', { 'content-type': 'text/plain; charset="UTF-8"' })).toMatchObject({ kind: 'text' });
  });
});
