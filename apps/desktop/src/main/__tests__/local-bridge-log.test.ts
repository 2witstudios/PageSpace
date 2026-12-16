import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createBridgeLog, redactBridgeLogLine } from '../local-bridge-log';

let dir = '';
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pagespace-bridge-log-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('the local bridge log', () => {
  test('appends timestamped lines to a file that survives the worker', async () => {
    const log = createBridgeLog({ dir: join(dir, 'logs'), now: () => new Date('2026-12-16T10:00:00.000Z') });
    log.write('worker started');
    log.write('worker exited (code 1)\n');
    expect(await readFile(join(dir, 'logs', 'local-bridge.log'), 'utf8')).toBe(
      '2026-12-16T10:00:00.000Z worker started\n2026-12-16T10:00:00.000Z worker exited (code 1)\n',
    );
  });

  test('rotates at its size limit and keeps a bounded number of files', async () => {
    const log = createBridgeLog({ dir, maxBytes: 200, maxFiles: 3, now: () => new Date(0) });
    for (let index = 0; index < 40; index += 1) log.write(`line ${String(index).padStart(2, '0')} ${'.'.repeat(40)}`);
    const files = (await readdir(dir)).sort();
    expect(files).toEqual(['local-bridge.log', 'local-bridge.log.1', 'local-bridge.log.2']);
    for (const file of files) expect((await readFile(join(dir, file))).length).toBeLessThanOrEqual(200);
    // The newest line is in the current file, the oldest kept ones in the highest-numbered file.
    expect(await readFile(join(dir, 'local-bridge.log'), 'utf8')).toContain('line 39');
    expect(await readFile(join(dir, 'local-bridge.log.2'), 'utf8')).not.toContain('line 00');
  });

  test.each([
    ['ASCII', 'a '.repeat(500)],
    ['multi-byte UTF-8', '€ '.repeat(500)],
    ['astral UTF-8', '😀 '.repeat(500)],
  ])('one entry never exceeds the size limit, measured in bytes (%s)', async (_case, line) => {
    const log = createBridgeLog({ dir, maxBytes: 200, now: () => new Date(0) });
    log.write(line);
    const written = await readFile(join(dir, 'local-bridge.log'));
    expect(written.length).toBeLessThanOrEqual(200);
    expect(written.at(-1)).toBe(0x0a);
    // Cut on a character boundary: what is kept decodes to the same text.
    expect(Buffer.from(written.toString('utf8')).equals(written)).toBe(true);
    expect(written.toString('utf8')).not.toContain('\uFFFD');
  });

  test('never throws when the file cannot be written: logging must not take the bridge down', () => {
    const log = createBridgeLog({ dir: join(dir, 'missing\0dir') });
    expect(() => log.write('anything')).not.toThrow();
  });

  test.each([
    ['a bearer token', 'token refused: Authorization: Bearer ps_sess_abcdef0123456789', 'ps_sess_abcdef0123456789'],
    ['a key in a field', 'privateKey=MC4CAQAwBQYDK2VwBCIEIDq0 serverPublicKey: "abc"', 'MC4CAQAwBQYDK2VwBCIEIDq0'],
    ['a JSON secret', '{"token":"eyJhbGciOiJFZERTQSJ9.payload.sig","ok":true}', 'eyJhbGciOiJFZERTQSJ9.payload.sig'],
    ['a long opaque value', `frame: ${'A1b2C3d4'.repeat(8)}`, 'A1b2C3d4A1b2C3d4A1b2C3d4A1b2C3d4'],
    ['a PEM block', '-----BEGIN PRIVATE KEY-----\nMIIBVQ\n-----END PRIVATE KEY-----', 'MIIBVQ'],
    ['a single-quoted value, as Node prints an object', "{ privateKey: 'MC4CAQAwBQYDK2VwBCIEIAbcd' }", 'MC4CAQAwBQYDK2VwBCIEIAbcd'],
    ['base64 with slashes', 'frame: MC4CAQAwBQYDK2VwBCIEIAbcd/efghijklmnopqrstuvw/xyzABCDEFGHIJKLMNOP', 'efghijklmnopqrstuvw'],
    ['one PEM body line, as the log splits it', 'MC4CAQAwBQYDK2VwBCIEIDq0+abc/def0123456789ABCDEFGHIJKLMNOPQRSTUV', 'MC4CAQAwBQYDK2VwBCIEIDq0'],
    ['basic credentials', 'Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
    ['a session cookie', 'Cookie: ps_session=abc.xyz; theme=dark', 'abc.xyz'],
  ])('redacts %s', (_case, line, secret) => {
    const redacted = redactBridgeLogLine(line);
    expect(redacted).not.toContain(secret);
    expect(redacted).toContain('[redacted]');
  });

  test.each([
    'connect failed: getaddrinfo ENOTFOUND pagespace.test (wss://pagespace.test/api/env-bridge/ws?envId=xxxxxxxxxxxxxxxxxxxxxxxx) dsk_xxxxxxxxxxxxxxxxxxxxxxxx 401',
    'session renewal failed: fetch failed; retrying',
    'could not open /Users/someone/Library/Application/Support/PageSpace/local-environments',
  ])('keeps what explains a failure: identifiers, URLs, paths, codes and messages (%s)', (line) => {
    expect(redactBridgeLogLine(line)).toBe(line);
  });
});
