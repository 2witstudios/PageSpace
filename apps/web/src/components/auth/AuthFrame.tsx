'use client';

import type { ReactNode } from 'react';
import { MotionConfig } from 'motion/react';
import { AuthFrameFooter } from './AuthFrameFooter';
import { BrandMark } from './BrandMark';

interface AuthFrameProps {
  children: ReactNode;
  /** Display name of the signed-in viewer; renders the "Signed in as" avatar in the card's corner. */
  signedInAs?: string;
}

/**
 * The v3 signed-out frame, "Quiet card" (IMX-1.13): one centred card, headed by the PageSpace mark
 * and name, on a single page surface with a soft blue glow at the top, and the site links under it.
 * It follows the app theme like every other page.
 * The glow fades in from the plain page color at the top edge: Safari fills the status bar and
 * toolbar above the page with that flat color, so any tint at the edge shows as a hard-edged band.
 * Both gradients end in their own color at zero alpha, not `transparent`: WebKit blends that through gray.
 * Pages render this through AuthLayout, never directly.
 */
export function AuthFrame({ children, signedInAs }: AuthFrameProps) {
  const initial = signedInAs?.trim().charAt(0).toUpperCase();
  return (
    // The entrance animations inside are motion's, which globals.css's reduced-motion rule can't reach.
    <MotionConfig reducedMotion="user">
      <div
        data-auth-frame=""
        className="flex h-dvh flex-col overflow-y-auto bg-background bg-[linear-gradient(var(--background),oklch(from_var(--background)_l_c_h/0)_120px),radial-gradient(900px_420px_at_50%_-10%,var(--auth-glow),oklch(from_var(--auth-glow)_l_c_h/0)_70%)] px-4 pb-[calc(1.125rem+var(--safe-area-bottom))] pt-[calc(1.5rem+var(--safe-area-top))] text-foreground"
      >
        <div
          data-testid="auth-frame-card"
          className="m-auto w-full max-w-[420px] shrink-0 rounded-2xl border border-border bg-auth-card px-5 pb-6 pt-7 shadow-[0_24px_60px_-28px_rgb(10_30_60/0.35)] wrap-anywhere sm:px-[30px] sm:pb-[26px] sm:pt-[34px]"
        >
          <div data-testid="auth-frame-brand" className="relative mb-[22px] flex items-center justify-center gap-[9px]">
            <BrandMark className="size-7 rounded-[7px]" />
            <span aria-hidden="true" className="text-[15px] font-semibold tracking-[-0.01em]">
              PageSpace
            </span>
            {initial && (
              <span
                role="img"
                aria-label={`Signed in as ${signedInAs}`}
                title={`Signed in as ${signedInAs}`}
                className="absolute right-0 grid size-7 place-items-center rounded-full bg-muted text-xs font-semibold text-muted-foreground"
              >
                {initial}
              </span>
            )}
          </div>
          {children}
        </div>
        <AuthFrameFooter />
      </div>
    </MotionConfig>
  );
}
