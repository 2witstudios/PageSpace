/**
 * The key and token formats chat recognises on sight, whatever they are called.
 * ONE list: the file cards use it to decide that a file holds secrets
 * (`services/sandbox/secret-file`), and the other tool cards and titles use it
 * to hide the value itself. A format added here is covered in both.
 *
 * It must recognise everything `findLiteralSecrets` does (a test holds it to
 * that). That one stays separate because it REFUSES to save a tool, where a
 * false positive costs more than a hidden value.
 *
 * Pure, and linear on hostile text: it also runs over whole files as they are
 * written, so no pattern may look further than a fixed distance and then fail.
 */

/** A run that must hold a digit: `sk-learn-something-very-long` is a name. Looked for within reach, so `sk-sk-sk-…` stays linear. */
const run = (chars: string, min: number): string => `(?=[${chars}]{0,200}\\d)[${chars}]{${min},}`;
const ALNUM = 'A-Za-z0-9';
const WORDY = 'A-Za-z0-9_-';

const FORMATS: readonly string[] = [
  // PageSpace: `mcp_`, and `ps_at_`, `ps_refresh_`, `ps_device_` … (auth/token-utils `generateToken`)
  `(?:mcp|ps_[a-z]{1,12})_[${ALNUM}]{24,}`,
  // OpenAI, Anthropic, Stripe and others in their style. `pk_` keys are public by design.
  `(?:sk|rk)[-_]${run(WORDY, 16)}`,
  // GitHub, GitLab
  `(?:ghp|gho|ghu|ghs|ghr)_[${ALNUM}]{20,}`,
  `github_pat_[A-Za-z0-9_]{20,}`,
  `(?:glpat|gldt|glrt)-${run(WORDY, 16)}`,
  // AWS, Google
  `(?:AKIA|ASIA)[A-Z0-9]{16}(?![${ALNUM}])`,
  `AIza[${WORDY}]{30,}`,
  `ya29\\.${run(WORDY, 16)}`,
  `GOCSPX-[${WORDY}]{16,}`,
  // Slack, SendGrid, Shopify, DigitalOcean, npm, PyPI, Hugging Face, Sentry, webhook signing
  `xox[abposr]-[A-Za-z0-9-]{8,}`,
  `xapp-${run('A-Za-z0-9-', 12)}`,
  `SG\\.[${WORDY}]{12,200}\\.[${WORDY}]{12,}`,
  `shp(?:at|ca|pa|ss)_[${ALNUM}]{16,}`,
  `do[opr]_v1_[${ALNUM}]{16,}`,
  `npm_[${ALNUM}]{30,}`,
  `pypi-[${WORDY}]{30,}`,
  `hf_[${ALNUM}]{24,}`,
  `sntry[su]_[A-Za-z0-9_+/=-]{24,}`,
  `whsec_[A-Za-z0-9+/=]{16,}`,
  // Vercel Blob, age
  `vercel_blob_rw_[A-Za-z0-9_]{16,}`,
  `AGE-SECRET-KEY-1[A-Z0-9]{30,}`,
  // JWT
  `eyJ[${WORDY}]{4,600}\\.[${WORDY}]{4,4000}\\.[${WORDY}]{4,}`,
];

const FORMATS_RE = new RegExp(`(?<![${ALNUM}])(?:${FORMATS.join('|')})`, 'g');
const PRIVATE_KEY_HEADER_RE = /-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----/;

/** `summer-sale-2024`, `utm_spring_v2`, `sk-fading-circle-dot-10`: words and small numbers joined up, not a token. */
export function isJoinedWords(value: string): boolean {
  const parts = value.split(/[-_+.]|%20/);
  return parts.length > 1 && parts.every((part) => /^([A-Za-z]?[a-z]*|[A-Z]+|\d{1,4}|v\d{1,3})$/.test(part));
}

/** Whether a text holds a key or token of a known format, or a private key. */
export function holdsKnownSecret(text: string): boolean {
  if (PRIVATE_KEY_HEADER_RE.test(text)) return true;
  for (const [found] of text.matchAll(FORMATS_RE)) if (!isJoinedWords(found)) return true;
  return false;
}

/** The text with every key and token of a known format replaced. Private keys span lines and are the caller's. */
export function replaceKnownTokens(text: string, replacement: string): string {
  return text.replace(FORMATS_RE, (found) => (isJoinedWords(found) ? found : replacement));
}
