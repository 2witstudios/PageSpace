'use client';

import { CheckCircle2 } from 'lucide-react';
import { AuthStatusCard } from './AuthStatusCard';

export type HandoffCompleteVariant = 'signed-in' | 'passkey-added';

interface HandoffCompleteCardProps {
  variant: HandoffCompleteVariant;
}

const TITLE: Record<HandoffCompleteVariant, string> = {
  'signed-in': 'You’re signed in',
  'passkey-added': 'Passkey added',
};

export function HandoffCompleteCard({ variant }: HandoffCompleteCardProps) {
  return (
    <AuthStatusCard
      icon={<CheckCircle2 className="h-5 w-5" />}
      tone="success"
      title={TITLE[variant]}
    >
      <p>Return to the PageSpace desktop app — you can safely close this window.</p>
    </AuthStatusCard>
  );
}
