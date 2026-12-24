'use client';

import type { ReactNode } from 'react';
import { CheckCircle2, Info, Loader2, ShieldAlert } from 'lucide-react';
import { isV3AuthEnabled } from '@/lib/imago/v3-auth-enabled';
import { AuthStatusCard } from './AuthStatusCard';

const KIND = {
  running: { Icon: Loader2, tone: 'info', iconClass: 'animate-spin', classicColor: 'text-muted-foreground' },
  notice: { Icon: Info, tone: 'neutral', iconClass: '', classicColor: 'text-muted-foreground' },
  done: { Icon: CheckCircle2, tone: 'success', iconClass: '', classicColor: 'text-muted-foreground' },
  failed: { Icon: ShieldAlert, tone: 'danger', iconClass: '', classicColor: 'text-destructive' },
} as const;

interface AuthProgressStatusProps {
  kind: keyof typeof KIND;
  title: string;
  /** Body copy, one paragraph each. */
  lines?: ReactNode[];
  action?: ReactNode;
}

/**
 * The working, failed and notice states of the pages that finish a sign-in by themselves
 * (magic-link redemption, desktop passkey handoff).
 */
export function AuthProgressStatus({ kind, title, lines = [], action }: AuthProgressStatusProps) {
  const { Icon, tone, iconClass, classicColor } = KIND[kind];

  if (isV3AuthEnabled()) {
    return (
      <AuthStatusCard
        icon={<Icon className={`size-[22px] ${iconClass}`} aria-hidden="true" />}
        tone={tone}
        title={title}
        action={action}
      >
        {lines.length > 0 && lines.map((line, i) => <p key={i}>{line}</p>)}
      </AuthStatusCard>
    );
  }

  return (
    <div className="flex flex-col items-center gap-4 py-6 text-center">
      <Icon className={`h-8 w-8 ${iconClass} ${classicColor}`} />
      <div>
        <p className="text-sm font-medium text-foreground">{title}</p>
        {lines.map((line, i) => (
          <p key={i} className={`${i === 0 ? 'mt-1' : 'mt-4'} text-xs text-muted-foreground`}>
            {line}
          </p>
        ))}
      </div>
      {action}
    </div>
  );
}
