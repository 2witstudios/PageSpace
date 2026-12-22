"use client";

import { useEffect } from 'react';
import { Button } from '@/imago/retained/components/ui/button';
import { useDocumentStore } from '@/imago/retained/stores/useDocumentStore';
import { useMobile } from '@/imago/retained/hooks/useMobile';
import { useDisplayPreferences } from '@/imago/retained/hooks/useDisplayPreferences';

export function EditorToggles() {
  const activeView = useDocumentStore((state) => state.activeView);
  const setActiveView = useDocumentStore((state) => state.setActiveView);
  const isMobile = useMobile();
  const { preferences, isLoading } = useDisplayPreferences();
  const shouldShowToggles = preferences.showCodeToggle;

  useEffect(() => {
    if (!isLoading && !shouldShowToggles && activeView === 'code') {
      setActiveView('rich');
    }
  }, [isLoading, shouldShowToggles, activeView, setActiveView]);

  if (!shouldShowToggles || isMobile) {
    return null;
  }

  return (
    <div role="group" aria-label="Editor mode" className="flex items-center gap-2">
      <Button
        variant={activeView === 'rich' ? 'secondary' : 'ghost'}
        size="sm"
        aria-pressed={activeView === 'rich'}
        onClick={() => setActiveView('rich')}
      >
        Rich
      </Button>
      <Button
        variant={activeView === 'code' ? 'secondary' : 'ghost'}
        size="sm"
        aria-pressed={activeView === 'code'}
        onClick={() => setActiveView('code')}
      >
        Code
      </Button>
    </div>
  );
}
