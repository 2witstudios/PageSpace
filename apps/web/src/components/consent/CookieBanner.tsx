'use client';

import { useState } from 'react';
import { MarketingLink } from '@/components/ui/MarketingLink';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { useConsentStore } from '@/stores/useConsentStore';
import { V3_ACTION_COLORS } from '@/components/auth/auth-v3-styles';

// The look of the Cookie consent board.
const V3 = {
  dialog:
    'fixed inset-x-4 bottom-4 z-[100] rounded-xl border border-border bg-background/95 p-4 text-foreground shadow-[0_10px_30px_rgb(0_0_0/0.12)] backdrop-blur-[12px]',
  copy: 'text-[13.5px] leading-[1.55] text-muted-foreground',
  panel: 'flex flex-col gap-2 rounded-[10px] bg-muted/60 p-3',
  row: 'flex items-center gap-2.5',
  label: 'text-[13px] font-normal leading-[1.45]',
  button: 'h-8 rounded-lg px-3.5 text-[13px] font-medium shadow-none',
  primary: V3_ACTION_COLORS,
  outline: 'border-border bg-transparent text-foreground hover:bg-accent',
  ghost: 'text-foreground hover:bg-muted',
} as const;

/**
 * GDPR/ePrivacy cookie consent banner. All decision logic lives in the pure
 * @pagespace/lib/consent functions (via useConsentStore); this is a thin UI shell.
 */
export function CookieBanner() {
  const acceptAll = useConsentStore((s) => s.acceptAll);
  const rejectNonEssential = useConsentStore((s) => s.rejectNonEssential);
  const saveCustom = useConsentStore((s) => s.saveCustom);

  const [customizing, setCustomizing] = useState(false);
  // Seed from the stored decision so a reopened banner reflects current choices.
  const [analytics, setAnalytics] = useState(
    () => useConsentStore.getState().state.categories.analytics,
  );
  const [preferences, setPreferences] = useState(
    () => useConsentStore.getState().state.categories.preferences,
  );

  return (
    <div
      role="dialog"
      aria-label="Cookie consent"
      aria-live="polite"
      className={V3.dialog}
    >
      <div className="mx-auto flex max-w-3xl flex-col gap-3">
        <div className={V3.copy}>
          <p>
            We use strictly necessary cookies to run PageSpace, plus optional cookies for analytics
            and preferences. Analytics includes session replay: a recording of how you use the pages,
            with text hidden and media blocked. Necessary cookies are always on. You can accept all,
            reject the optional ones, or choose which to allow. See our{' '}
            <MarketingLink href="/privacy" className="underline hover:text-foreground">
              Privacy Policy
            </MarketingLink>{' '}
            and{' '}
            <MarketingLink href="/cookies" className="underline hover:text-foreground">
              Cookie Policy
            </MarketingLink>{' '}
            for details.
          </p>
        </div>

        {customizing && (
          <div className={V3.panel}>
            <div className={`${V3.row} opacity-70`}>
              <Checkbox id="consent-necessary" checked disabled />
              <Label htmlFor="consent-necessary" className={V3.label}>
                Strictly necessary — required to run the app (always on)
              </Label>
            </div>
            <div className={V3.row}>
              <Checkbox
                id="consent-analytics"
                checked={analytics}
                onCheckedChange={(c) => setAnalytics(c === true)}
              />
              <Label htmlFor="consent-analytics" className={V3.label}>
                Analytics — helps us understand product usage and fix errors, and includes session
                replay: some visits, and visits with an error, are recorded with text hidden and media
                blocked
              </Label>
            </div>
            <div className={V3.row}>
              <Checkbox
                id="consent-preferences"
                checked={preferences}
                onCheckedChange={(c) => setPreferences(c === true)}
              />
              <Label htmlFor="consent-preferences" className={V3.label}>
                Preferences — remembers choices and enables third-party sign-in (Google)
              </Label>
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2">
          {customizing ? (
            <Button
              size="sm"
              className={`${V3.button} ${V3.primary}`}
              onClick={() => saveCustom({ analytics, preferences })}
            >
              Save choices
            </Button>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              className={`${V3.button} ${V3.ghost}`}
              onClick={() => setCustomizing(true)}
            >
              Customize
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            className={`${V3.button} ${V3.outline}`}
            onClick={() => rejectNonEssential()}
          >
            Reject optional
          </Button>
          <Button
            size="sm"
            className={`${V3.button} ${V3.primary}`}
            onClick={() => acceptAll()}
          >
            Accept all
          </Button>
        </div>
      </div>
    </div>
  );
}
