'use client';

import React, { memo } from 'react';
import { Boxes } from 'lucide-react';
import { cn } from '@/imago/retained/lib/utils';

export interface ModelListModel {
  id: string;
  displayName: string;
  provider: string;
  free?: boolean;
  contextWindow?: number;
}

export interface ModelListProvider {
  provider: string;
  name: string;
  dynamic?: boolean;
  models: ModelListModel[];
}

interface ModelListRendererProps {
  providers: ModelListProvider[];
  className?: string;
}

const formatContext = (tokens?: number): string | null => {
  if (!tokens || tokens <= 0) return null;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 === 0 ? 0 : 1)}M ctx`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K ctx`;
  return `${tokens} ctx`;
};

export const ModelListRenderer: React.FC<ModelListRendererProps> = memo(function ModelListRenderer({
  providers,
  className,
}) {
  const models = providers.flatMap((family) => family.models);

  return (
    <div className={cn('rounded-md border border-border bg-muted/30 text-sm', className)}>
      <div className="flex items-center gap-2 border-b border-border px-3 py-2 font-medium">
        <Boxes className="h-4 w-4 text-muted-foreground" />
        <span>Available models</span>
        <span className="text-muted-foreground">· {models.length}</span>
      </div>
      {models.length === 0 ? (
        <p className="px-3 py-2 text-xs text-muted-foreground">No models available.</p>
      ) : (
        <ul className="max-h-80 space-y-1 overflow-y-auto p-3">
          {models.map((model) => (
            <li key={`${model.provider}:${model.id}`} className="flex items-center gap-2">
              <span className="truncate">{model.displayName}</span>
              {model.free && <span className="text-xs text-muted-foreground">Free</span>}
              <span className="ml-auto shrink-0 text-xs text-muted-foreground">{formatContext(model.contextWindow)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});
