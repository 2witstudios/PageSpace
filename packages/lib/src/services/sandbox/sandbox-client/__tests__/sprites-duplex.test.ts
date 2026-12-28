/**
 * ADR 0012 — `openSpawnedDuplex`: the Sprite driver's duplex exec for the
 * account relay. Output streams through as it arrives, writes go to the live
 * stdin, a drop BEFORE the socket opened is the cold-start wake and is retried
 * on a fresh spawn (it never ran the command), a drop after it is reported and
 * never retried, and kill is a SIGKILL of the current command.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { openSpawnedDuplex, type SpriteCommandLike } from '../sprites';

type Fake = SpriteCommandLike & { readonly written: string[]; readonly killed: string[]; emit(event: string, ...args: unknown[]): void; out(text: string): void; err(text: string): void };

function fakeCommand({ withStdin = true }: { withStdin?: boolean } = {}): Fake {
  const events = new EventEmitter();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const written: string[] = [];
  const killed: string[] = [];
  return {
    stdout: { on: (event, listener) => stdout.on(event, listener) },
    stderr: { on: (event, listener) => stderr.on(event, listener) },
    ...(withStdin ? { stdin: { write: (data: string | Buffer) => void written.push(String(data)) } } : {}),
    on: (event, listener) => events.on(event, listener as (...args: unknown[]) => void),
    kill: (signal) => void killed.push(signal ?? 'SIGTERM'),
    written,
    killed,
    emit: (event, ...args) => void events.emit(event, ...args),
    out: (text) => void stdout.emit('data', Buffer.from(text)),
    err: (text) => void stderr.emit('data', text),
  };
}

const noDelay = { baseDelayMs: 0 };
const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('openSpawnedDuplex', () => {
  it('given output and an exit, should stream stdout and stderr as buffers and report the exit code', () => {
    const command = fakeCommand();
    const duplex = openSpawnedDuplex(() => command, noDelay);
    const seen: unknown[] = [];
    duplex.onStdout((chunk) => seen.push(['out', chunk.toString()]));
    duplex.onStderr((chunk) => seen.push(['err', chunk.toString()]));
    duplex.onExit((code) => seen.push(['exit', code]));
    command.emit('spawn');
    command.out('a');
    command.err('b');
    command.emit('exit', 4);
    expect(seen).toEqual([['out', 'a'], ['err', 'b'], ['exit', 4]]);
  });

  it('should say it has started only once the connection has opened', () => {
    const command = fakeCommand();
    const duplex = openSpawnedDuplex(() => command, noDelay);
    expect(duplex.started?.()).toBe(false);
    command.emit('spawn');
    expect(duplex.started?.()).toBe(true);
  });

  it('given a write, should send it to the command’s live stdin', () => {
    const command = fakeCommand();
    const duplex = openSpawnedDuplex(() => command, noDelay);
    duplex.write('{"t":"res"}\n');
    expect(command.written).toEqual(['{"t":"res"}\n']);
  });

  it('given a command without stdin, should refuse to write rather than drop the answer silently', () => {
    const duplex = openSpawnedDuplex(() => fakeCommand({ withStdin: false }), noDelay);
    expect(() => duplex.write('x')).toThrow(/stdin/);
  });

  it('given a drop before the socket opened, should re-spawn and stream from the fresh command', async () => {
    const commands = [fakeCommand(), fakeCommand()];
    let spawned = 0;
    const duplex = openSpawnedDuplex(() => commands[spawned++]!, noDelay);
    const seen: string[] = [];
    const errors: unknown[] = [];
    duplex.onStdout((chunk) => seen.push(chunk.toString()));
    duplex.onError((error) => errors.push(error));
    commands[0]!.emit('error', new Error('WebSocket error'));
    await flush();
    commands[1]!.emit('spawn');
    commands[1]!.out('ran once');
    expect({ spawned, seen, errors }).toEqual({ spawned: 2, seen: ['ran once'], errors: [] });
  });

  it('given the same pre-open failure reported twice before the retry fires, should start exactly one replacement', async () => {
    const commands = [fakeCommand(), fakeCommand(), fakeCommand()];
    let spawned = 0;
    const duplex = openSpawnedDuplex(() => commands[spawned++]!, noDelay);
    const seen: string[] = [];
    duplex.onStdout((chunk) => seen.push(chunk.toString()));
    const drop = new Error('WebSocket error');
    commands[0]!.emit('error', drop);
    commands[0]!.emit('error', drop);
    await flush();
    await flush();
    commands[1]!.emit('spawn');
    commands[1]!.out('ran once');
    duplex.kill();
    expect({ spawned, seen, killed: commands[1]!.killed }).toEqual({ spawned: 2, seen: ['ran once'], killed: ['SIGKILL'] });
  });

  it('given a drop after the socket opened, should report the error and never re-spawn', async () => {
    let spawned = 0;
    const command = fakeCommand();
    const duplex = openSpawnedDuplex(() => {
      spawned += 1;
      return command;
    }, noDelay);
    const errors: unknown[] = [];
    duplex.onError((error) => errors.push(error));
    command.emit('spawn');
    command.emit('error', new Error('socket closed'));
    await flush();
    expect({ spawned, errors: errors.length }).toEqual({ spawned: 1, errors: 1 });
  });

  it('given every attempt drops before opening, should report the last error after the attempt budget', async () => {
    let spawned = 0;
    const duplex = openSpawnedDuplex(() => {
      spawned += 1;
      const command = fakeCommand();
      setTimeout(() => command.emit('error', new Error(`drop ${spawned}`)), 0);
      return command;
    }, { ...noDelay, maxAttempts: 3 });
    const errors: unknown[] = [];
    duplex.onError((error) => errors.push(error));
    for (let waited = 0; errors.length === 0 && waited < 5_000; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
    expect({ spawned, errors: errors.length }).toEqual({ spawned: 3, errors: 1 });
  });

  it('given kill, should SIGKILL the current command and not re-spawn after a later drop', async () => {
    let spawned = 0;
    const command = fakeCommand();
    const duplex = openSpawnedDuplex(() => {
      spawned += 1;
      return command;
    }, noDelay);
    duplex.kill();
    command.emit('error', new Error('closed by kill'));
    await flush();
    expect({ killed: command.killed, spawned }).toEqual({ killed: ['SIGKILL'], spawned: 1 });
  });

  it('given kill before the connection opened, should kill again once it opens', () => {
    const command = fakeCommand();
    const duplex = openSpawnedDuplex(() => command, noDelay);
    duplex.kill();
    command.emit('spawn');
    expect(command.killed).toEqual(['SIGKILL', 'SIGKILL']);
  });
});
