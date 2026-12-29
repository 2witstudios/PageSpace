import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TreePage } from '@/hooks/usePageTree';

const openPdf = vi.hoisted(() => {
  // pdf.js wants it as it loads, and jsdom has none.
  vi.stubGlobal('DOMMatrix', class {});
  return vi.fn();
});
vi.mock('@/lib/files/pdf-by-range', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/files/pdf-by-range')>()),
  openPdf,
}));

import { FileUnavailableError } from '@/lib/files/download-file';
import { PdfTooLargeError } from '@/lib/files/pdf-by-range';
import PDFViewer from '../PDFViewer';

const page = { id: 'pdf-1', title: 'Plans.pdf', fileSize: 30_000_000 } as TreePage;
const tryAgain = () => screen.queryByRole('button', { name: 'Try again' });

beforeEach(() => void openPdf.mockReset());

describe('PDFViewer', () => {
  it('opens the PDF again when asked to after the connection was lost', async () => {
    openPdf.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockReturnValue(new Promise(() => undefined));
    render(<PDFViewer page={page} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(openPdf).toHaveBeenCalledTimes(2);
    expect(tryAgain()).toBeNull();
  });

  it.each([new PdfTooLargeError(), new FileUnavailableError(403)])('offers only the download when trying again cannot help: %s', async (error) => {
    openPdf.mockRejectedValue(error);
    render(<PDFViewer page={page} />);
    expect(await screen.findByText(error.message)).toBeInTheDocument();
    expect(tryAgain()).toBeNull();
    expect(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument();
  });
});
