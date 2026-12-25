'use client';

import type { ReactNode } from 'react';
import { AuthFrame } from './AuthFrame';

interface AuthLayoutProps {
  children: ReactNode;
  /** Shown as the "Signed in as" avatar. */
  signedInAs?: string;
}

/** Every auth page renders through this, so re-skins land in one place. */
export function AuthLayout({ children, signedInAs }: AuthLayoutProps) {
  return <AuthFrame {...(signedInAs && { signedInAs })}>{children}</AuthFrame>;
}
