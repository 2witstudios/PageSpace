/**
 * Builds a real, well-formed PDF whose pages each carry the given content
 * stream, so pdfjs parses and renders it for real. A page stream of
 * `0 0 1 rg 100 100 200 200 re f` paints a blue square; a text stream uses the
 * standard Helvetica font.
 */
export function buildPdf(pageStreams: string[], mediaBox = '0 0 612 792'): Buffer {
  const objects: string[] = [];
  objects.push('<</Type/Catalog/Pages 2 0 R>>');
  const firstPageObj = 4;
  const kids = pageStreams.map((_, i) => `${firstPageObj + i * 2} 0 R`).join(' ');
  objects.push(`<</Type/Pages/Kids[${kids}]/Count ${pageStreams.length}>>`);
  objects.push('<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>');
  pageStreams.forEach((stream, i) => {
    objects.push(`<</Type/Page/Parent 2 0 R/MediaBox[${mediaBox}]/Resources<</Font<</F1 3 0 R>>>>/Contents ${firstPageObj + i * 2 + 1} 0 R>>`);
    objects.push(`<</Length ${stream.length}>>stream\n${stream}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj${body}endobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'binary');
}
