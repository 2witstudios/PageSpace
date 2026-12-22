import { MarketingLink } from '@/components/ui/MarketingLink';
import { V3_FINE_PRINT_BASE, V3_LEGAL_LINK } from './auth-v3-styles';

/**
 * The one legal paragraph on the v3 sign-in and signup cards. Continuing past it is the
 * affirmative confirmation for Google and Apple, which have no form to hold a checkbox.
 */
export function AuthLegalNotice() {
  return (
    <p className={`mt-[18px] ${V3_FINE_PRINT_BASE}`}>
      By continuing you confirm you&apos;re 16 or older and agree to the{' '}
      <MarketingLink href="/terms" className={V3_LEGAL_LINK}>Terms</MarketingLink>
      {' '}and{' '}
      <MarketingLink href="/privacy" className={V3_LEGAL_LINK}>Privacy Policy</MarketingLink>
      . AI features send what you use them with to OpenRouter and the model provider you choose.
    </p>
  );
}
