'use client';

import type { ReactNode } from 'react';
import { BrandMark } from './BrandMark';

interface AuthFrameProps {
  children: ReactNode;
  /** Display name of the signed-in viewer; renders the "Signed in as" avatar on the brand panel. */
  signedInAs?: string;
}

/**
 * The v3 signed-out frame: a blue brand panel (logo, name, what PageSpace is) beside a rounded
 * sheet holding one centred card column. On phones the panel becomes a header band above the
 * sheet. It follows the app theme like every other page.
 * Pages render this through AuthLayout, never directly.
 */
export function AuthFrame({ children, signedInAs }: AuthFrameProps) {
  const initial = signedInAs?.trim().charAt(0).toUpperCase();
  return (
    <div
      data-auth-frame=""
      className="flex h-dvh flex-col overflow-hidden bg-[oklch(0.35_0.08_235)] text-foreground lg:flex-row dark:bg-[oklch(0.26_0.05_235)]"
    >
      <div
        data-testid="auth-frame-brand"
        className="flex shrink-0 items-center justify-between gap-6 px-5 pb-3.5 pt-[calc(0.875rem+var(--safe-area-top))] text-white lg:w-[36%] lg:max-w-[520px] lg:flex-col lg:items-start lg:p-10"
      >
        <div className="flex items-center gap-3">
          <BrandMark className="size-8 rounded-lg lg:size-9" />
          <span aria-hidden="true" className="text-base font-semibold tracking-[-0.01em] lg:text-lg">
            PageSpace
          </span>
        </div>
        <p className="hidden max-w-[340px] text-[26px] font-semibold leading-[1.25] tracking-[-0.02em] text-balance lg:mt-auto lg:block">
          Documents, channels and AI agents in one workspace.
        </p>
        {initial && (
          <span
            role="img"
            aria-label={`Signed in as ${signedInAs}`}
            title={`Signed in as ${signedInAs}`}
            className="grid size-8 place-items-center rounded-full bg-white/15 text-xs font-semibold"
          >
            {initial}
          </span>
        )}
      </div>
      <div
        data-testid="auth-frame-sheet"
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto rounded-t-[22px] bg-background px-6 pb-[calc(2.5rem+var(--safe-area-bottom))] pt-10 lg:my-2 lg:rounded-tr-none lg:rounded-l-[22px]"
      >
        <div data-testid="auth-frame-card" className="m-auto w-full max-w-[400px] wrap-anywhere">
          {children}
        </div>
      </div>
    </div>
  );
}
