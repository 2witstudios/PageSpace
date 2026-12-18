/**
 * ADR 0012 — the relay's wire: line-delimited JSON frames on the exec's own
 * stdout (guest → server) and stdin (server → guest). Every guest frame is
 * hostile input: anything that is not a well-formed frame is kept as plain
 * output and never acted on, and a line longer than the cap is a protocol
 * violation the session kills the run for.
 */
import { describe, expect, it } from 'vitest';
import { createLineSplitter, encodeHostResponse, parseGuestFrame } from '../relay-frames';

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

describe('parseGuestFrame', () => {
  it('given an out frame, should decode its base64 bytes as stdout', () => {
    expect(parseGuestFrame(JSON.stringify({ t: 'out', d: b64('hello\n') }))).toEqual({ kind: 'out', data: Buffer.from('hello\n') });
  });

  it('given an err frame, should decode its base64 bytes as stderr', () => {
    expect(parseGuestFrame(JSON.stringify({ t: 'err', d: b64('oops') }))).toEqual({ kind: 'err', data: Buffer.from('oops') });
  });

  it('given a req frame with a positive integer id and a string body, should return the request', () => {
    expect(parseGuestFrame(JSON.stringify({ t: 'req', id: 7, body: '{"a":1}' }))).toEqual({ kind: 'req', id: 7, body: '{"a":1}' });
  });

  it('given an exit frame with an integer code, should return the exit code', () => {
    expect(parseGuestFrame(JSON.stringify({ t: 'exit', code: 3 }))).toEqual({ kind: 'exit', code: 3 });
  });

  it('given anything that is not a well-formed frame, should keep it verbatim as noise and never act on it', () => {
    const lines = [
      'plain text from a crashed stub',
      '{"t":"req","id":"7","body":"x"}',
      '{"t":"req","id":0,"body":"x"}',
      '{"t":"req","id":1.5,"body":"x"}',
      '{"t":"req","id":1,"body":{}}',
      '{"t":"exit","code":"0"}',
      '{"t":"out","d":5}',
      '{"t":"res","id":1,"body":"x"}',
      '[1,2]',
      'null',
    ];
    const actual = lines.map((line) => parseGuestFrame(line));
    const expected = lines.map((text) => ({ kind: 'noise', text }));
    expect(actual).toEqual(expected);
  });
});

describe('encodeHostResponse', () => {
  it('given a request id and a JSON body, should encode one newline-terminated res frame', () => {
    const actual = encodeHostResponse({ id: 4, body: '{"ok":true}' });
    expect(actual).toBe('{"t":"res","id":4,"body":"{\\"ok\\":true}"}\n');
  });
});

describe('createLineSplitter', () => {
  it('given chunks that split lines anywhere, should yield whole lines in order', () => {
    const splitter = createLineSplitter({ maxLineBytes: 100 });
    const actual = [...splitter.push(Buffer.from('ab')), ...splitter.push(Buffer.from('c\nde\nf')), ...splitter.push(Buffer.from('g\n'))];
    expect(actual).toEqual([{ ok: true, line: 'abc' }, { ok: true, line: 'de' }, { ok: true, line: 'fg' }]);
  });

  it('given a trailing partial line, should yield it on flush', () => {
    const splitter = createLineSplitter({ maxLineBytes: 100 });
    splitter.push(Buffer.from('tail'));
    expect(splitter.flush()).toEqual([{ ok: true, line: 'tail' }]);
  });

  it('given a line longer than the cap, should report an overflow instead of buffering it', () => {
    const splitter = createLineSplitter({ maxLineBytes: 8 });
    const actual = splitter.push(Buffer.from('0123456789'));
    expect(actual).toEqual([{ ok: false, reason: 'line_too_long' }]);
  });

  it('given a multi-byte character split across chunks, should decode it whole', () => {
    const splitter = createLineSplitter({ maxLineBytes: 100 });
    const bytes = Buffer.from('é\n');
    const actual = [...splitter.push(bytes.subarray(0, 1)), ...splitter.push(bytes.subarray(1))];
    expect(actual).toEqual([{ ok: true, line: 'é' }]);
  });
});
