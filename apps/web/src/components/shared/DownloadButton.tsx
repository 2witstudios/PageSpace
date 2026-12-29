'use client';

import { useState, type ComponentProps } from 'react';
import { Download } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { downloadFile } from '@/lib/files/download-file';

interface DownloadButtonProps {
  fileId: string;
  /** For an attachment, which has no page to take its name from. */
  name?: string;
  variant?: ComponentProps<typeof Button>['variant'];
}

/** Downloads a stored file with the browser's own download. */
export function DownloadButton({ fileId, name, variant = 'outline' }: DownloadButtonProps) {
  const [starting, setStarting] = useState(false);
  const start = async () => {
    setStarting(true);
    try {
      await downloadFile(fileId, name);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'The download could not be started');
    } finally {
      setStarting(false);
    }
  };
  return (
    <Button onClick={() => void start()} disabled={starting} variant={variant} size="sm">
      <Download className="mr-2 h-4 w-4" />
      Download
    </Button>
  );
}
