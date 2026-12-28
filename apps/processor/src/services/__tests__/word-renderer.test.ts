import mammoth from 'mammoth';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { documentLine } from '../document-line';
import { FileTimeLimitError } from '../file-child';
import { DocumentLineBusyError, convertStoredWord, renderWordInChild } from '../word-renderer';
import { buildDocx } from './build-docx';

const BROKEN = path.join(__dirname, 'fixtures/broken-file-child.mjs');
const nobodyLeaves = new AbortController().signal;
const stored = (content: string | Buffer) => async () => Buffer.from(content);

describe('renderWordInChild (real child process)', () => {
  it('gives the HTML the web server used to make: mammoth’s, with long gaps closed and the ends trimmed', async () => {
    const docx = buildDocx(['  First &lt;b&gt; &amp; more', 'one\n\n \n\ntwo', 'Last']);
    const { value } = await mammoth.convertToHtml({ buffer: docx });
    const asBefore = value.replace(/\n\s*\n\s*\n/g, '\n\n').trim();

    const { html, warningCount } = await renderWordInChild(docx);

    expect(html).toBe(asBefore);
    expect(html).toContain('one\n\ntwo');
    expect(html).toContain('&lt;b&gt; &amp; more');
    expect(warningCount).toBe(0);
  }, 30_000);

  it('says what is wrong with a file that is not a Word document', async () => {
    await expect(renderWordInChild(Buffer.from('not a document'))).rejects.toThrow(/zip/);
  }, 30_000);
});

describe('convertStoredWord', () => {
  it('ends a document that never returns, in words that say how long it had, and lets the next through', async () => {
    const stuck = convertStoredWord(stored('never returns'), nobodyLeaves, { childPath: BROKEN, timeLimitMs: 1500 });
    const next = convertStoredWord(stored(buildDocx(['Next'])), nobodyLeaves);

    const error = await stuck.then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(FileTimeLimitError);
    expect(String(error)).toContain('This Word document took longer than 2 seconds to convert');
    expect((await next)?.html).toBe('<p>Next</p>');
  }, 30_000);

  it('counts fetching the file against the same limit', async () => {
    const load = (signal: AbortSignal) =>
      new Promise<null>((resolve) => signal.addEventListener('abort', () => resolve(null)));
    await expect(convertStoredWord(load, nobodyLeaves, { timeLimitMs: 100 })).rejects.toBeInstanceOf(FileTimeLimitError);
  });

  it('gives up waiting for another document, without fetching the file', async () => {
    let finish = () => {};
    const other = documentLine.run(() => new Promise<void>((resolve) => { finish = resolve; }));
    const load = vi.fn(stored('x'));

    await expect(convertStoredWord(load, nobodyLeaves, { waitMs: 50 })).rejects.toBeInstanceOf(DocumentLineBusyError);

    finish();
    await other;
    expect(load).not.toHaveBeenCalled();
  });

  it('ends the process when the person leaves, and frees the line', async () => {
    const leaving = new AbortController();
    const conversion = convertStoredWord(stored('never returns'), leaving.signal, { childPath: BROKEN });
    setTimeout(() => leaving.abort(new Error('gone')), 500);

    const started = Date.now();
    await expect(conversion).rejects.toThrow('gone');
    expect(await documentLine.run(async () => 'free')).toBe('free');
    expect(Date.now() - started).toBeLessThan(5000);
  }, 30_000);

  it('answers null when the file is not stored', async () => {
    expect(await convertStoredWord(async () => null, nobodyLeaves)).toBeNull();
  });
});
