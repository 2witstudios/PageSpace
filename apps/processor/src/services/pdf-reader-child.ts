import { runAsFileChild } from './file-child-main';
import { readPdf, type PdfText, type RasterizedPdfPage } from './pdf-pipeline';

/** The process pdf-reader starts for one PDF. */
export type PdfValue = { kind: 'text'; text: PdfText } | { kind: 'page'; page: RasterizedPdfPage };

runAsFileChild<PdfValue>((bytes, [maxPages], give) =>
  readPdf(bytes, {
    maxPages: Number(maxPages),
    onText: (text) => void give({ kind: 'text', text }),
    // The next page is not rendered until this one is saved.
    onPage: (page) => give({ kind: 'page', page }),
  }),
);
