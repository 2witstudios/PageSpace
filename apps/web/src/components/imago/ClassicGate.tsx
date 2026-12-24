import type { ReactNode } from 'react';
import { servesClassicPages } from '@/lib/imago/page-redirect';
import { LeaveClassic } from './LeaveClassic';

/**
 * Wraps every layout of the classic UI, so none of it renders outside the end-to-end tests
 * (IMX-4.5). Middleware redirects these pages first (pageRedirect); this holds the line for the
 * requests its matcher skips, router prefetches.
 */
export function ClassicGate({ children }: { readonly children: ReactNode }) {
  return servesClassicPages({ E2E_SERVE_CLASSIC: process.env.E2E_SERVE_CLASSIC }) ? children : <LeaveClassic />;
}
