import React from 'react';
import { KeyRound } from 'lucide-react';
import type { LineChangeCounts } from '@pagespace/lib/utils/compact-line-diff';

interface SecretFileCardProps {
  path: string;
  /** How much a write or edit changed. Null when that is not known; left out for a read. */
  counts?: LineChangeCounts | null;
  environment?: string;
}

const lines = (count: number): string => `${count} ${count === 1 ? 'line' : 'lines'}`;

/** A file that holds secrets: which one, and how much of it changed, but nothing it says. */
export const SecretFileCard: React.FC<SecretFileCardProps> = ({ path, counts, environment }) => {
  const change = counts ? `${lines(counts.added)} added, ${lines(counts.removed)} removed.` : null;
  return (
    <div className="rounded-lg border bg-card overflow-hidden my-2 shadow-sm">
      <div className="flex items-center gap-2 px-3 py-2 bg-muted/30 border-b">
        <KeyRound className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span dir="rtl" className="text-sm font-medium truncate" title={path}><bdi dir="ltr">{path}</bdi></span>
      </div>
      <p className="p-3 text-xs text-muted-foreground">
        {[change, 'This file can hold secrets, so its content is not shown here.', environment && `On ${environment}.`].filter(Boolean).join(' ')}
      </p>
    </div>
  );
};
