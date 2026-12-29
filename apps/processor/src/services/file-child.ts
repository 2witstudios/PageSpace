import { fork } from 'child_process';
import path from 'path';
import { pathToFileURL } from 'url';
import type { ChildMessage, ValueHandled } from './file-child-main';

/** What the file is called, and what was being done with it, in messages people read. */
export type FileKind = 'PDF' | 'Word document' | 'image';
export type FileVerb = 'read' | 'process' | 'convert';

const inWords = (ms: number): string => {
  if (ms < 60_000) return `${Math.round(ms / 1000)} seconds`;
  const minutes = Math.round(ms / 60_000);
  return minutes > 1 ? `${minutes} minutes` : 'a minute';
};

/** The file took too long. Trying again would take as long, so callers should not. */
export class FileTimeLimitError extends Error {
  constructor(file: FileKind, verb: FileVerb, limitMs: number) {
    super(
      `This ${file} took longer than ${inWords(limitMs)} to ${verb}, so processing was stopped. The file itself is kept.`,
    );
    this.name = 'FileTimeLimitError';
  }
}

/** Reading the file took more memory than one file may have, by itself. Trying again would end the same. */
export class FileMemoryLimitError extends Error {
  constructor(file: FileKind, verb: FileVerb) {
    super(`This ${file} needs more memory to ${verb} than is available. The file itself is kept.`);
    this.name = 'FileMemoryLimitError';
  }
}

/**
 * The most memory a child's JavaScript may use. The file itself is held outside
 * it. On the 1280 MB machine this leaves room for the processor and one other
 * job (measured by __tests__/large-files/measure.ts); without it, Node allows
 * itself about half of the machine.
 */
const CHILD_HEAP_MB = 512;

/**
 * How a process ends when V8 reaches CHILD_HEAP_MB. SIGKILL is not the same: the
 * kernel sends it when the whole machine is out of memory, which may be the
 * doing of another job, so the file can be fine when it is tried again.
 */
const HEAP_LIMIT_SIGNAL = 'SIGABRT';

export interface FileChildRun<Value> {
  file: FileKind;
  verb: FileVerb;
  /** The program to run: one that calls runAsFileChild. */
  childPath: string;
  args: string[];
  bytes: Buffer;
  timeLimitMs: number;
  /** Ends the process early, with the signal's reason as the error. */
  signal?: AbortSignal;
  /** Called with each thing the program finds, one at a time. It waits until this is done. */
  onValue: (value: Value) => void | Promise<void>;
}

/** What tests replace. */
export type FileChildOverrides = Partial<Pick<FileChildRun<unknown>, 'timeLimitMs' | 'childPath'>>;

/** The path of a program next to this file, which is TypeScript in development and JS in the build. */
export const fileChildPath = (name: string): string => path.join(__dirname, `${name}${path.extname(__filename)}`);

/** In development and tests the child is TypeScript and needs tsx to run; the build has plain JS. */
const loaderFor = (childPath: string) =>
  childPath.endsWith('.ts') ? ['--import', pathToFileURL(require.resolve('tsx')).href] : [];

/**
 * Work on one file in a process of its own, and end that process when the work
 * is done or its time is up.
 *
 * The libraries that open files cannot be stopped from inside. pdf.js and
 * mammoth work on the calling thread, where a file that keeps them busy never
 * lets a timer run, so the whole processor, /health included, would stand still
 * (#3561). sharp and Tesseract work on other threads, but sharp's own timeout is
 * not looked at while a file is being decoded, and Tesseract throws some errors
 * where nobody can catch them (#3566). Killing the process leaves no work or
 * memory behind, and a file that needs more memory than there is ends only it.
 */
export function runFileChild<Value>(run: FileChildRun<Value>): Promise<void> {
  const { file, verb, childPath, args, bytes, timeLimitMs, signal, onValue } = run;

  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = fork(childPath, [String(bytes.length), ...args], {
      // Nothing of ours: it handles untrusted files and needs no secrets.
      env: { PATH: process.env.PATH, NODE_ENV: process.env.NODE_ENV },
      execArgv: [`--max-old-space-size=${CHILD_HEAP_MB}`, ...loaderFor(childPath)],
      serialization: 'advanced',
      stdio: ['pipe', 'inherit', 'inherit', 'ipc'],
    });
    const kill = () => void child.kill('SIGKILL');
    let settled = false;

    const settle = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.off('exit', kill);
      signal?.removeEventListener('abort', stop);
      kill();
      if (error) reject(error);
      else resolve();
    };

    const stop = () => settle(signal?.reason);
    signal?.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(() => settle(new FileTimeLimitError(file, verb, timeLimitMs)), timeLimitMs);
    // A child stuck in a loop would not notice the processor leaving.
    process.on('exit', kill);

    const handle = async (message: ChildMessage<Value>) => {
      if (settled) return;
      if (message.type === 'done') return settle(null);
      if (message.type === 'failed') return settle(Object.assign(new Error(message.message), { name: message.name }));
      await onValue(message.value);
      if (!settled) child.send({ type: 'value-handled' } satisfies ValueHandled, () => undefined);
    };

    let handling = Promise.resolve();
    child.on('message', (message: ChildMessage<Value>) => {
      handling = handling.then(() => handle(message)).catch(settle);
    });
    child.on('error', settle);
    // It waits to be ended, so leaving by itself is always a crash.
    child.on('exit', (code, signal) => {
      if (signal === HEAP_LIMIT_SIGNAL) return settle(new FileMemoryLimitError(file, verb));
      settle(new Error(`The ${file} reader stopped unexpectedly (${signal ?? `exit code ${code}`})`));
    });
    // The child can be gone before it has read everything; 'exit' reports that.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(bytes);
  });
}

/** The same, for a program that finds one thing. */
export async function valueFromFileChild<Value>(run: Omit<FileChildRun<Value>, 'onValue'>): Promise<Value> {
  const values: Value[] = [];
  await runFileChild<Value>({ ...run, onValue: (value) => void values.push(value) });
  if (values.length === 0) throw new Error(`The ${run.file} reader returned nothing`);
  return values[0];
}
