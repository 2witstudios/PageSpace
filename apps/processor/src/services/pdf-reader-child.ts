import { readPdf, type PdfText, type RasterizedPdfPage } from './pdf-pipeline';

/**
 * The process pdf-reader starts for one PDF. It gets the file on stdin and has
 * no database, storage or credentials: everything it finds goes back over IPC.
 */

export type ChildMessage =
  | { type: 'text'; value: PdfText }
  | { type: 'page'; value: RasterizedPdfPage }
  | { type: 'done' }
  | { type: 'failed'; name: string; message: string };

/** The parent's answer to a page. Until it comes, the next page is not rendered. */
export interface PageSaved {
  type: 'page-saved';
}

const send = (message: ChildMessage) =>
  new Promise<void>((resolve, reject) => {
    process.send?.(message, undefined, undefined, (error) => (error ? reject(error) : resolve()));
  });

async function readStdin(size: number): Promise<Buffer> {
  const bytes = Buffer.alloc(size);
  let filled = 0;
  for await (const chunk of process.stdin) {
    filled += (chunk as Buffer).copy(bytes, filled);
  }
  if (filled !== size) throw new Error('The PDF did not arrive whole');
  return bytes;
}

async function main(): Promise<void> {
  const [size, maxPages] = process.argv.slice(2).map(Number);
  let pageSaved: () => void = () => undefined;
  process.on('message', () => pageSaved());

  await readPdf(await readStdin(size), {
    maxPages,
    onText: (value) => void send({ type: 'text', value }),
    onPage: async (value) => {
      const saved = new Promise<void>((resolve) => {
        pageSaved = resolve;
      });
      await send({ type: 'page', value });
      await saved;
    },
  });
}

// The processor is gone, so nobody is left to read for.
process.on('disconnect', () => process.exit());

main()
  .then(
    () => send({ type: 'done' }),
    (error: unknown) =>
      send({
        type: 'failed',
        name: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      }),
  )
  .finally(() => process.exit());
