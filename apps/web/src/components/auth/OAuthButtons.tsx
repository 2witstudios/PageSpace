'use client';

import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { Loader2 } from 'lucide-react';
import { MarketingLink } from '@/components/ui/MarketingLink';
import { Button } from '@/components/ui/button';
import { useCapacitor } from '@/hooks/useCapacitor';
import { isDesktopPlatform } from '@/lib/desktop-auth';
import { cn } from '@/lib/utils';
import { isV3AuthEnabled } from '@/lib/imago/v3-auth-enabled';
import { authControlClass } from './auth-v3-styles';

interface OAuthButtonsProps {
  onGoogleClick: () => void;
  onAppleClick: () => void;
  disabled?: boolean;
  isGoogleLoading?: boolean;
  isAppleLoading?: boolean;
}

export function OAuthButtons({
  onGoogleClick,
  onAppleClick,
  disabled = false,
  isGoogleLoading = false,
  isAppleLoading = false,
}: OAuthButtonsProps) {
  const isAnyLoading = isGoogleLoading || isAppleLoading;
  const v3 = isV3AuthEnabled();
  // The Android app has no native Apple SDK, and Apple's web flow leaves the app for the
  // external browser, so the button could never sign the app in (#2559). Android browsers
  // are not the app: Apple's web flow works there, and they keep the button.
  const { isAndroid } = useCapacitor();
  // The desktop app can't complete the Apple web return either, so hide the button there
  // too. Detected in an effect (like useCapacitor) to match the server render and avoid a
  // hydration mismatch.
  const [isDesktop, setIsDesktop] = useState(false);
  useEffect(() => {
    setIsDesktop(isDesktopPlatform());
  }, []);
  const showApple = !isAndroid && !isDesktop;
  const buttonClass = cn('w-full', v3 ? 'gap-2' : 'gap-3', authControlClass());

  return (
    <div className={cn('flex flex-col', v3 ? 'gap-2.5' : 'gap-3')}>
      <motion.div
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.1, duration: 0.3 }}
        whileHover={{ scale: 1.01 }}
        whileTap={{ scale: 0.99 }}
      >
        <Button
          type="button"
          variant="outline"
          className={buttonClass}
          onClick={onGoogleClick}
          disabled={disabled || isAnyLoading}
        >
          {isGoogleLoading ? (
            <Loader2 className="h-5 w-5 animate-spin" />
          ) : (
            <>
              <svg className="h-5 w-5" viewBox="0 0 24 24">
                <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" />
                <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
                <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" />
                <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
              </svg>
              <span>Continue with Google</span>
            </>
          )}
        </Button>
      </motion.div>

      {showApple && (
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.2, duration: 0.3 }}
          whileHover={{ scale: 1.01 }}
          whileTap={{ scale: 0.99 }}
        >
          <Button
            type="button"
            variant="outline"
            className={buttonClass}
            onClick={onAppleClick}
            disabled={disabled || isAnyLoading}
          >
            {isAppleLoading ? (
              <Loader2 className="h-5 w-5 animate-spin" />
            ) : (
              <>
                <svg className="h-5 w-5" viewBox="0 0 24 24" fill="currentColor">
                  <path d="M17.05 20.28c-.98.95-2.05.8-3.08.35-1.09-.46-2.09-.48-3.24 0-1.44.62-2.2.44-3.06-.35C2.79 15.25 3.51 7.59 9.05 7.31c1.35.07 2.29.74 3.08.8 1.18-.24 2.31-.93 3.57-.84 1.51.12 2.65.72 3.4 1.8-3.12 1.87-2.38 5.98.48 7.13-.57 1.5-1.31 2.99-2.54 4.09l.01-.01zM12.03 7.25c-.15-2.23 1.66-4.07 3.74-4.25.29 2.58-2.34 4.5-3.74 4.25z" />
                </svg>
                <span>Continue with Apple</span>
              </>
            )}
          </Button>
        </motion.div>
      )}

      {/* ToS + age attestation for OAuth: continuing past this disclosure is the
          affirmative confirmation (OAuth has no form to collect a checkbox). The v3
          pages state it once for the whole card instead, in AuthLegalNotice. */}
      {!v3 && (
        <p className="text-center text-xs text-muted-foreground">
          By continuing with {showApple ? 'Google or Apple' : 'Google'}, you confirm you are at least 16 and agree to our{' '}
          <MarketingLink href="/terms" className="underline hover:text-foreground">
            Terms
          </MarketingLink>{' '}
          and{' '}
          <MarketingLink href="/privacy" className="underline hover:text-foreground">
            Privacy Policy
          </MarketingLink>
          . AI features send the content you use them with
          to OpenRouter and the model provider you choose.
        </p>
      )}
    </div>
  );
}
