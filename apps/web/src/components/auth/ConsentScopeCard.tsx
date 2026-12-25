import type { ReactNode } from 'react';
import { V3_HEADING } from './auth-v3-styles';

interface ConsentScopeCardProps {
  /** The consent question, e.g. "PageSpace CLI is requesting access". */
  title: string;
  /** Adds the "Built by PageSpace" badge. */
  firstParty: boolean;
  /** One row per granted scope, already rendered to human text. */
  scopeDescriptions: string[];
  /** Action buttons and status, rendered under the scope list. */
  children?: ReactNode;
}

/**
 * The consent narration shared by /activate (device flow) and /oauth/consent.
 */
export function ConsentScopeCard({
  title,
  firstParty,
  scopeDescriptions,
  children,
}: ConsentScopeCardProps) {
  const badge = firstParty ? (
    <span className="ml-2 inline-block whitespace-nowrap align-middle rounded-full bg-primary-soft px-2 py-0.5 text-xs font-medium text-auth-link">
      Built by PageSpace
    </span>
  ) : null;

  return (
    <div>
      <h1 className={V3_HEADING}>
        {title}
        {badge}
      </h1>
      <ul className="mt-6 overflow-hidden rounded-xl border border-border bg-background">
        {scopeDescriptions.map((text, i) => (
          <li
            key={i}
            className={`flex gap-2.5 px-3.5 py-3 text-[13.5px] leading-[1.5] text-foreground${i > 0 ? ' border-t border-border' : ''}`}
          >
            {text}
          </li>
        ))}
      </ul>
      {children}
    </div>
  );
}
