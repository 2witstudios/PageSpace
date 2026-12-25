"use client";

import { useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { usePublishStatusStore } from '@/stores/usePublishStatusStore';
import { usePublishActions } from '../usePublishActions';

/** Under the switch of a private page that is published: its public copy stays up, with Unpublish for someone who may. */
export function PrivateSiteNote({ pageId }: { pageId: string }) {
  const { status, isBusy, unpublish } = usePublishActions(pageId);
  const fetchStatus = usePublishStatusStore((s) => s.fetchStatus);

  useEffect(() => {
    void fetchStatus(pageId);
  }, [pageId, fetchStatus]);

  if (!status?.published) return null;
  return (
    <div role="status" className="mt-2 flex items-center justify-between gap-4 rounded-lg border p-4">
      <p className="text-xs text-muted-foreground">
        This page is still published. Anyone can open it on the public site.
      </p>
      {status.canEdit && (
        <Button variant="outline" size="sm" onClick={() => void unpublish()} disabled={isBusy}>
          {isBusy ? 'Unpublishing…' : 'Unpublish'}
        </Button>
      )}
    </div>
  );
}
