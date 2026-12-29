'use client';

import { useState, useEffect } from 'react';
import { TreePage } from '@/hooks/usePageTree';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DownloadButton } from '@/components/shared/DownloadButton';
import { FileUnavailableError } from '@/lib/files/download-file';
import { PDF_BY_RANGE_OPTIONS, PdfTooLargeError, openPdf, type PdfSource } from '@/lib/files/pdf-by-range';
import { PdfControls } from './PdfControls';

// Dynamically import react-pdf to avoid SSR issues
type ReactPdfModule = typeof import('react-pdf');
let Document: ReactPdfModule['Document'] | null = null;
let Page: ReactPdfModule['Page'] | null = null;
let pdfjs: ReactPdfModule['pdfjs'] | null = null;

if (typeof window !== 'undefined') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const reactPdf = require('react-pdf') as ReactPdfModule;
  Document = reactPdf.Document;
  Page = reactPdf.Page;
  pdfjs = reactPdf.pdfjs;

  // Set up the worker for PDF.js (bundled locally for air-gapped deployments)
  pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';

  // Import styles
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('react-pdf/dist/Page/AnnotationLayer.css');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('react-pdf/dist/Page/TextLayer.css');
}

interface PDFViewerProps {
  page: TreePage;
}

export default function PDFViewer({ page }: PDFViewerProps) {
  const [file, setFile] = useState<PdfSource['file'] | null>(null);
  const [numPages, setNumPages] = useState<number | null>(null);
  const [pageNumber, setPageNumber] = useState(1);
  const [scale, setScale] = useState(1);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [isClient, setIsClient] = useState(false);

  // Check if we're on the client
  useEffect(() => {
    setIsClient(true);
  }, []);

  useEffect(() => {
    if (!isClient || !pdfjs) return;
    let left = false;
    let source: PdfSource | null = null;
    const fail = (err: unknown) => {
      if (!left) setError(err instanceof Error ? err : new Error('Failed to load PDF'));
    };

    setIsLoading(true);
    setError(null);
    setFile(null);
    openPdf(page.id, { fileSize: page.fileSize, Transport: pdfjs.PDFDataRangeTransport, onError: fail })
      .then((opened) => {
        source = opened;
        if (left) opened.close();
        else setFile(opened.file);
      })
      .catch(fail)
      .finally(() => {
        if (!left) setIsLoading(false);
      });

    return () => {
      left = true;
      source?.close();
    };
  }, [page.id, page.fileSize, isClient, attempt]);

  function onDocumentLoadSuccess({ numPages }: { numPages: number }) {
    setNumPages(numPages);
  }

  if (!isClient) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (error) {
    const canTryAgain = !(error instanceof PdfTooLargeError || error instanceof FileUnavailableError);
    return (
      <div className="flex flex-col items-center justify-center gap-4 h-full p-8">
        <p className="text-muted-foreground text-center">{error.message || 'Failed to load PDF'}</p>
        <div className="flex gap-2">
          {canTryAgain && <Button variant="outline" onClick={() => setAttempt((n) => n + 1)}>Try again</Button>}
          <DownloadButton fileId={page.id} />
        </div>
      </div>
    );
  }

  if (!Document || !Page) {
    return (
      <div className="flex items-center justify-center h-full">
        <p className="text-muted-foreground">PDF viewer is loading...</p>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col">
      {/* PDF Navigation Controls */}
      <PdfControls
        pageNumber={pageNumber}
        numPages={numPages}
        scale={scale}
        onPageChange={setPageNumber}
        onScaleChange={setScale}
      />

      {/* PDF Document */}
      <div className="flex-1 overflow-auto flex justify-center p-4">
        {file && (
          <Document
            file={file}
            options={PDF_BY_RANGE_OPTIONS}
            onLoadSuccess={onDocumentLoadSuccess}
            onLoadError={(error) => {
              console.error('PDF load error:', error);
              setError(error);
            }}
            loading={
              <div className="flex items-center justify-center">
                <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
              </div>
            }
          >
            <Page 
              pageNumber={pageNumber}
              scale={scale}
              className="shadow-lg"
              renderTextLayer={true}
              renderAnnotationLayer={true}
            />
          </Document>
        )}
      </div>
    </div>
  );
}