import React from 'react';
import { maskSecrets } from '@/lib/ai/tools/mask-secrets';

interface ToolDetailsProps {
  title: string;
  values: Record<string, unknown> | null;
  /** Fields shown elsewhere on the card. */
  hide?: readonly string[];
}

const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);

/** `driveId` → "Drive id", `add_labels` → "Add labels". */
const fieldLabel = (key: string): string => {
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** A call's fields, with secrets masked, for a tool no richer card knows. Renders nothing when there are none. */
export const ToolDetails: React.FC<ToolDetailsProps> = ({ title, values, hide = [] }) => {
  // Masked as a whole: in { name: 'DB_PASSWORD', value: '…' } one field says what the other is.
  const masked = maskSecrets(values ?? {}) as Record<string, unknown>;
  const rows = Object.entries(masked).filter(([key, value]) => !hide.includes(key) && !isEmpty(value));
  if (rows.length === 0) return null;
  return (
    <div className="rounded-lg border bg-card overflow-hidden my-2 shadow-sm">
      <div className="px-3 py-2 bg-muted/30 border-b">
        <span className="text-sm font-medium text-muted-foreground">{title}</span>
      </div>
      <dl className="max-h-[300px] space-y-2 overflow-auto p-3 text-xs">
        {rows.map(([key, value]) => (
          <div key={key}>
            <dt className="text-muted-foreground">{fieldLabel(key)}</dt>
            <dd className="whitespace-pre-wrap break-words font-mono">
              {typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value)}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
};
