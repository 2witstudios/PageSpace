// Stands in for a file-child program with a file that goes wrong. The "file" on
// stdin says how. A loop here blocks the process as a parser stuck on a file does.
let how = '';
for await (const chunk of process.stdin) how += chunk;

const give = (value) => new Promise((resolve) => process.send({ type: 'value', value }, resolve));

if (how === 'never returns') for (;;);
if (how === 'crashes') process.exit(7);
// As the kernel does when the machine is out of memory.
if (how === 'is killed') process.kill(process.pid, 'SIGKILL');
if (how === 'takes all memory') {
  const held = [];
  for (;;) held.push(Array.from({ length: 100_000 }, (_, i) => ({ i })));
}
if (how === 'gives its pid and never returns') {
  await give({ text: `child ${process.pid}` });
  for (;;);
}
if (how === 'never finishes rendering') {
  const pageSaved = new Promise((resolve) => {
    let handled = 0;
    process.on('message', () => ++handled === 2 && resolve());
  });
  await give({ kind: 'text', text: { text: `child ${process.pid}`, pageCount: 3, scan: true } });
  await give({ kind: 'page', page: { pageNumber: 1, buffer: Buffer.from('jpeg'), mimeType: 'image/jpeg' } });
  await pageSaved;
  for (;;);
}
if (how === 'shows its environment') {
  const text = Object.keys(process.env).join(' ');
  await give({ kind: 'text', text: { text, pageCount: 1, scan: false } });
  process.send({ type: 'done' });
}
