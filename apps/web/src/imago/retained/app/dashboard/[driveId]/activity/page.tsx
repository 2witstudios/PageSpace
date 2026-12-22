'use client';

import { useParams } from '@/imago/routing/navigation';
import { Suspense } from 'react';
import { Skeleton } from '@/imago/retained/components/ui/skeleton';
import { DriveActivityTimeline } from '@/imago/retained/components/activity/DriveActivityTimeline';
import { useAllDrives } from '@/imago/ui/frame/drives/use-section-scope';

/** A drive's activity; with Activity switched to All drives, the viewer's own across every drive. */
function DriveActivityContent() {
  const { driveId } = useParams<{ driveId: string }>();
  const allDrives = useAllDrives(driveId);
  return <DriveActivityTimeline driveId={allDrives ? null : driveId} />;
}

export default function DriveActivityPage() {
  return (
    <Suspense
      fallback={
        <div className="px-4 py-6 sm:px-6">
          <Skeleton className="h-96" />
        </div>
      }
    >
      <DriveActivityContent />
    </Suspense>
  );
}
