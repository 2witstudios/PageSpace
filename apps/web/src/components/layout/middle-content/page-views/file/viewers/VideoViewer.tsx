'use client';

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { VideoPlayer } from '@/components/shared/VideoPlayer';
import { TreePage } from '@/hooks/usePageTree';

export default function VideoViewer({ page }: { page: TreePage }) {
  const [isLoading, setIsLoading] = useState(true);

  return (
    <div className="relative flex flex-col items-center justify-center h-full p-4 bg-muted/10">
      {isLoading && (
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
        </div>
      )}
      <VideoPlayer
        key={page.id}
        fileId={page.id}
        poster={`/api/files/${page.id}/thumbnail`}
        className="min-h-0 max-w-full max-h-full rounded-lg"
        style={{ visibility: isLoading ? 'hidden' : 'visible' }}
        onReady={() => setIsLoading(false)}
      />
    </div>
  );
}
