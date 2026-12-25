/**
 * Classify a verified Google ID token's `azp` (authorized party) — the client
 * that actually requested the token — into a coarse category, for observability
 * only. A native sign-in's token is requested by a native client; a web / One
 * Tap credential is requested by the web client. Returns a category, never the
 * id itself, so it is safe to log.
 */
export type GoogleAzpCategory = 'web' | 'ios' | 'other' | 'missing';

export function classifyGoogleAzp(azp: string | undefined | null): GoogleAzpCategory {
  if (!azp) return 'missing';
  if (azp === process.env.GOOGLE_OAUTH_CLIENT_ID) return 'web';
  if (azp === process.env.GOOGLE_OAUTH_IOS_CLIENT_ID) return 'ios';
  return 'other';
}
