'use client';
import { History, X } from 'lucide-react';
import { Button } from '@/imago/retained/components/ui/button';
import { Sheet, SheetClose, SheetContent, SheetTitle } from '@/imago/retained/components/ui/sheet';
import SidebarActivityTab from '@/imago/retained/components/layout/right-sidebar/ai-assistant/SidebarActivityTab';

export type PageHistoryProps = {
  readonly pageId: string;
  readonly pageTitle: string;
  readonly open: boolean;
  /** Void action: the sheet asks to open or close. */
  readonly onOpenChange: (open: boolean) => void;
};

/**
 * "Version history" from the page "…" menu: the Page history side sheet for this page (search,
 * All / AI changes, the retention meta and the expandable rows with undo / rollback). It has no
 * trigger of its own; the page's tools own whether it is open.
 */
export function PageHistory({ pageId, pageTitle, open, onOpenChange }: PageHistoryProps) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        showCloseButton={false}
        aria-label="Page history"
        className="w-[420px] max-w-full gap-0 p-0 sm:max-w-[420px]"
      >
        <div className="flex h-12 flex-none items-center gap-2 border-b pr-2 pl-4">
          <History className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <SheetTitle className="text-sm font-semibold">Page history</SheetTitle>
          <span className="max-w-[180px] truncate rounded-full bg-accent px-2 text-xs text-accent-foreground">
            {pageTitle}
          </span>
          <span className="flex-1" />
          <SheetClose asChild>
            <Button variant="ghost" size="icon" aria-label="Close page history" title="Close page history">
              <X aria-hidden="true" />
            </Button>
          </SheetClose>
        </div>
        <SidebarActivityTab pageId={pageId} />
      </SheetContent>
    </Sheet>
  );
}
