'use client';

import { useState, useEffect } from 'react';
import { imagoBrowserPath } from '@/imago/retained-adapters/navigation';
import { Button } from '@/imago/retained/components/ui/button';
import { Copy } from 'lucide-react';
import { toast } from 'sonner';

interface PageLinkSectionProps {
  pageId: string;
  driveId: string;
}

async function copyToClipboard(text: string, label: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(`${label} copied to clipboard`);
  } catch {
    toast.error(`Could not copy ${label} to clipboard`);
  }
}

function CopyableRow({ label, value, ariaLabel, copyLabel }: { label: string; value: string; ariaLabel: string; copyLabel: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-8 shrink-0 text-xs text-muted-foreground">{label}</span>
      <input
        type="text"
        readOnly
        value={value}
        aria-label={ariaLabel}
        className="flex-1 h-[30px] min-w-0 px-2.5 text-xs font-mono bg-muted rounded-lg border border-border truncate focus:ring-2 focus:ring-ring cursor-text"
        onClick={(e) => (e.target as HTMLInputElement).select()}
      />
      <Button
        variant="ghost"
        size="sm"
        className="h-[30px] px-2 shrink-0"
        onClick={() => copyToClipboard(value, label)}
        disabled={!value}
        aria-label={copyLabel}
        title={copyLabel}
      >
        <Copy className="h-3.5 w-3.5" />
      </Button>
    </div>
  );
}

export function PageLinkSection({ pageId, driveId }: PageLinkSectionProps) {
  // window is read in an effect so the dialog renders identically on server and client
  const [origin, setOrigin] = useState('');
  useEffect(() => {
    setOrigin(window.location.origin);
  }, []);

  const pageUrl = origin ? `${origin}${imagoBrowserPath(`/dashboard/${driveId}/${pageId}`)}` : '';

  return (
    <div className="space-y-2">
      <CopyableRow label="Link" value={pageUrl} ariaLabel="Page link" copyLabel="Copy page link" />
      <CopyableRow label="ID" value={pageId} ariaLabel="Page ID" copyLabel="Copy page id" />
    </div>
  );
}
