'use client';

import type { ReactNode } from 'react';
import { CheckCircle2, Info, Loader2, ShieldAlert } from 'lucide-react';
import { AuthStatusCard } from './AuthStatusCard';

const KIND = {
  running: { Icon: Loader2, tone: 'info', iconClass: 'animate-spin' },
  notice: { Icon: Info, tone: 'neutral', iconClass: '' },
  done: { Icon: CheckCircle2, tone: 'success', iconClass: '' },
  failed: { Icon: ShieldAlert, tone: 'danger', iconClass: '' },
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
  const { Icon, tone, iconClass } = KIND[kind];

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
