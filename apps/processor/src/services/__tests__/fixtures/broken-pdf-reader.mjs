// Stands in for pdf-reader-child with a PDF that goes wrong. The "file" on
// stdin says how. A loop here blocks the process as a parser stuck on a file does.
let how = '';
for await (const chunk of process.stdin) how += chunk;

const send = (message) => new Promise((resolve) => process.send(message, resolve));

if (how === 'never returns') for (;;);
if (how === 'crashes') process.exit(7);
if (how === 'never finishes rendering') {
  await send({ type: 'text', value: { text: `reader ${process.pid}`, pageCount: 3, scan: true } });
  const saved = new Promise((resolve) => process.once('message', resolve));
  await send({ type: 'page', value: { pageNumber: 1, buffer: Buffer.from('jpeg'), mimeType: 'image/jpeg' } });
  await saved;
  for (;;);
}
if (how === 'shows its environment') {
  await send({ type: 'text', value: { text: Object.keys(process.env).join(' '), pageCount: 1, scan: false } });
  await send({ type: 'done' });
}
