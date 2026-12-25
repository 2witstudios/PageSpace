'use client';

import { Filter } from 'lucide-react';
import { Button } from '@/components/ui/button';

export function TaskFilterButton({
  activeFilterCount,
  onClick,
}: {
  activeFilterCount: number;
  onClick: () => void;
}) {
  return (
    <Button
      variant="outline"
      size="icon"
      className="h-10 w-10 shrink-0 relative"
      onClick={onClick}
      // Icon-only: without a name this announces as just "button", and the
      // count badge beside it is decorative markup a screen reader skips.
      aria-label={
        activeFilterCount > 0 ? `Filters (${activeFilterCount} active)` : 'Filters'
      }
    >
      <Filter className="h-4 w-4" />
      {activeFilterCount > 0 && (
        <span className="absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-medium text-primary-foreground">
          {activeFilterCount}
        </span>
      )}
    </Button>
  );
}
