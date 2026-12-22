'use client';

import type { ReactNode } from 'react';
import {
  V3_BODY,
  V3_HEADING,
  V3_ICON_BOX,
  V3_ICON_BOX_DANGER,
  V3_ICON_BOX_NEUTRAL,
  V3_ICON_BOX_SUCCESS,
} from './auth-v3-styles';

const ICON_TONE = {
  info: V3_ICON_BOX,
  neutral: V3_ICON_BOX_NEUTRAL,
  success: V3_ICON_BOX_SUCCESS,
  danger: V3_ICON_BOX_DANGER,
} as const;

interface AuthStatusCardProps {
  /** Icon shown in the tinted tile above the title. */
  icon: ReactNode;
  tone?: keyof typeof ICON_TONE;
  title: string;
  children?: ReactNode;
  /** Optional call to action rendered below the body copy. */
  action?: ReactNode;
}

/**
 * The v3 status card used by the signed-out status routes (email verified, check your email,
 * account deleted, magic-link redemption, desktop passkey handoff). Rendered only inside the
 * Imago-enabled branch; classic status pages keep their own markup.
 */
export function AuthStatusCard({ icon, tone = 'info', title, children, action }: AuthStatusCardProps) {
  return (
    <div>
      <span className={ICON_TONE[tone]}>{icon}</span>
      <h1 className={V3_HEADING}>{title}</h1>
      {children && <div className={`space-y-2 ${V3_BODY}`}>{children}</div>}
      {action && <div className="mt-6 flex w-full flex-col gap-3">{action}</div>}
    </div>
  );
}
