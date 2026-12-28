/**
 * The child's side of file-child. A program gets its file on stdin and has no
 * database, storage or credentials: everything it finds goes back over IPC.
 */

export type ChildMessage<Value> =
  | { type: 'value'; value: Value }
  | { type: 'done' }
  | { type: 'failed'; name: string; message: string };

/** The parent's answer to a value. */
export interface ValueHandled {
  type: 'value-handled';
}

/** Hands a value to the parent. Resolves when the parent has dealt with it. */
export type Give<Value> = (value: Value) => Promise<void>;

async function readStdin(size: number): Promise<Buffer> {
  const bytes = Buffer.alloc(size);
  let filled = 0;
  for await (const chunk of process.stdin) {
    filled += (chunk as Buffer).copy(bytes, filled);
  }
  if (filled !== size) throw new Error('The file did not arrive whole');
  return bytes;
}

/** Run this process as a program for runFileChild. It stays until the parent ends it. */
export function runAsFileChild<Value>(work: (bytes: Buffer, args: string[], give: Give<Value>) => Promise<void>): void {
  const [size, ...args] = process.argv.slice(2);
  const send = (message: ChildMessage<Value>) => void process.send?.(message);

  // The parent answers values in the order it got them.
  const waiting: Array<() => void> = [];
  process.on('message', () => waiting.shift()?.());
  // The processor is gone, so nobody is left to work for.
  process.on('disconnect', () => process.exit());

  const give: Give<Value> = (value) =>
    new Promise((resolve) => {
      waiting.push(resolve);
      send({ type: 'value', value });
    });

  readStdin(Number(size))
    .then((bytes) => work(bytes, args, give))
    .then(
      () => send({ type: 'done' }),
      (error: unknown) =>
        send({
          type: 'failed',
          name: error instanceof Error ? error.name : 'Error',
          message: error instanceof Error ? error.message : String(error),
        }),
    );
}
