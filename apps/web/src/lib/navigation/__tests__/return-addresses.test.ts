// Every address Stripe, Google, Apple or an integration sends a person back to stays in the browser
// the flow began in: opened in the iOS app, it would finish where they may not be signed in.
//
// iOS compares each hop of a redirect with the last page the browser showed (the provider's), so
// this covers where our own handlers send them on to, and the pages that redirect again.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { stripeReturnDestination, stripeReturnPath } from '@pagespace/lib/billing/stripe-return';
import { GOOGLE_CALENDAR_DEFAULT_RETURN_PATH } from '@/lib/integrations/google-calendar/return-url';
import { ZOOM_DEFAULT_RETURN_PATH } from '@/lib/integrations/zoom/return-url';
import { claims } from './aasa';

const SRC = path.resolve(__dirname, '../../..');
const ROOTS = [SRC, path.resolve(SRC, '../../../packages/lib/src'), path.resolve(SRC, '../../control-plane/src'), path.resolve(SRC, '../../marketing/src')];
const REPO = path.resolve(SRC, '../../..');

/** Source files under the roots, by their path in the repository, tests left out. */
const sources = ROOTS.flatMap((root) =>
  readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((entry) => /\.tsx?$/.test(entry) && !/__tests__|\.test\./.test(entry))
    .map((entry) => path.join(root, entry)))
  .map((file) => ({ file: path.relative(REPO, file).split(path.sep).join('/'), text: readFileSync(file, 'utf8') }));

/** Hands a provider a return address, or answers a request by sending the browser somewhere. */
const RETURNS = /Response\.redirect\(|\b(?:return|success|cancel|refresh)_url['"]?\s*:|\bredirect_uri['"]?\s*[:,]|status:\s*30[12378]\b|http-equiv="refresh"|createOrgBillingPortalSession\(orgId/;

/** `path` as sign-in returns to it. Anywhere can be the `next`, so these are the shapes of screens it names. */
const signedIn = ['/d', '/d/d1', '/d/d1/files/p1?invited=1', '/p/p1', '/c/c1', '/dm/c1', '/account/connections?connection_requested=1', '/orgs/o1/settings', '/s/t', '/invite/t', '/dashboard/d1/p1', '/d/d1/tasks/view', '/account/tasks']
  .map((next) => `${next}${next.includes('?') ? '&' : '?'}auth=success`);
const signInFailed = ['/auth/signin?error=oauth_error', '/auth/signin?error=login_retry&next=%2Fd', '/auth/signin?error=apple_login_retry&next=%2Fd'];
const stripe = (surface: 'classic' | 'imago', flow: 'plan' | 'credits') =>
  (['success', 'canceled'] as const).flatMap((result) => {
    const back = stripeReturnPath(surface, flow, result);
    return ['', '&redirect_status=succeeded', '&redirect_status=failed'].flatMap((status) =>
      [`${back}${status}`, stripeReturnDestination(new URLSearchParams(`${back.split('?')[1]}${status}`)) ?? 'no destination']);
  });
const orgPayment = ['succeeded', 'failed', 'pending'].map((status) => `/orgs/o1/settings?payment_intent=pi_1&payment_intent_client_secret=s&redirect_status=${status}`);

/** Every such file, and all the addresses on pagespace.ai it can send a person to. Empty: none on this host. */
const ADDRESSES: Readonly<Record<string, readonly string[]>> = {
  // Stripe
  'apps/web/src/app/api/stripe/create-credit-topup/route.ts': [...stripe('classic', 'credits'), ...stripe('imago', 'credits')],
  'apps/web/src/app/api/stripe/return/route.ts': [...stripe('classic', 'plan'), ...stripe('imago', 'plan'), ...stripe('classic', 'credits'), ...stripe('imago', 'credits')],
  'apps/web/src/components/billing/EmbeddedCheckoutForm.tsx': stripe('classic', 'plan'),
  'apps/web/src/imago/retained/components/billing/EmbeddedCheckoutForm.tsx': stripe('imago', 'plan'),
  'apps/web/src/app/api/stripe/portal/route.ts': ['/account/billing'],
  'apps/web/src/app/api/orgs/[orgId]/billing/portal/route.ts': ['/orgs/o1/settings/billing'],
  'apps/web/src/lib/org-billing/org-subscription.ts': ['/orgs/o1/settings/billing'],
  'apps/web/src/components/orgs/OrgPaymentForm.tsx': orgPayment,
  'apps/web/src/imago/retained/components/orgs/OrgPaymentForm.tsx': orgPayment,
  'apps/control-plane/src/routes/billing.ts': ['/'],
  // Google and Apple sign-in, and the emailed links that sign in or confirm a session
  'apps/web/src/app/api/auth/google/signin/route.ts': ['/api/auth/google/callback', '/auth/signin'],
  'apps/web/src/app/api/auth/google/callback/route.ts': [...signedIn, ...signInFailed],
  'apps/web/src/app/api/auth/apple/signin/route.ts': ['/api/auth/apple/callback', '/auth/signin'],
  'apps/web/src/app/api/auth/apple/callback/route.ts': [...signedIn, ...signInFailed],
  'apps/web/src/app/api/auth/magic-link/verify/route.ts': [...signedIn, '/d?auth=success&welcome=true', '/auth/passkey-setup?next=%2Fd&auth=success', '/auth/signin?error=magic_link_expired'],
  'apps/web/src/app/api/auth/step-up/magic-link/verify/route.ts': ['/auth/reauthenticate#step_up_token=t', '/account/mcp#step_up_token=t', '/d/d1/settings/environments#step_up_token=t', '/oauth/consent?client_id=x#step_up_token=t'],
  'apps/web/src/app/api/auth/verify-email/route.ts': ['/d?auth=success'],
  // Integrations
  'apps/web/src/app/api/integrations/google-calendar/connect/route.ts': ['/api/integrations/google-calendar/callback'],
  'apps/web/src/app/api/integrations/google-calendar/callback/route.ts': ['/account?error=oauth_config', `${GOOGLE_CALENDAR_DEFAULT_RETURN_PATH}?connected=true`, `${GOOGLE_CALENDAR_DEFAULT_RETURN_PATH}?error=access_denied`, '/settings/integrations/google-calendar?connected=true'],
  'apps/web/src/app/api/integrations/zoom/connect/route.ts': ['/api/integrations/zoom/callback'],
  'apps/web/src/app/api/integrations/zoom/callback/route.ts': [`${ZOOM_DEFAULT_RETURN_PATH}?connected=true`, `${ZOOM_DEFAULT_RETURN_PATH}?error=access_denied`, '/settings/integrations?connected=true'],
  'apps/web/src/app/api/user/integrations/callback/route.ts': ['/account/integrations?connected=true', '/account/integrations?error=access_denied', '/d/d1/settings/integrations?connected=true', '/dashboard/d1/settings/integrations?connected=true'],
  'packages/lib/src/integrations/oauth/oauth-handler.ts': ['/api/user/integrations/callback'],
  // An agent's own account
  'apps/web/src/lib/agent-accounts/google-enrollment-flow.ts': ['/api/agent-accounts/oauth/google/callback'],
  'apps/web/src/lib/agent-accounts/google-enrollment-callback.ts': ['/account/agent-accounts?agentAccount=connected', '/account/agent-accounts?agentAccount=cancelled', '/d/d1/files/p1?agentAccount=connected', '/d/d1/agents?scope=all&agentAccount=failed'],
  'packages/lib/src/agent-accounts/executor/plane-http-adapter.ts': [],
  // PageSpace as the provider: a loopback address of the CLI, or the consent page
  'apps/web/src/app/api/oauth/authorize/route.ts': ['/oauth/consent?client_id=x', '/api/oauth/authorize?client_id=x'],
  // Token requests, server to server
  'apps/web/src/app/api/auth/apple/native/route.ts': [],
  'packages/lib/src/auth/apple/apple-token-api.ts': [],
  // Not a provider's return: files, preview hosts, unsubscribing, and an address that has moved (its query kept)
  'apps/web/src/app/(classic)/dashboard/[driveId]/[pageId]/view/route.ts': [],
  'apps/web/src/app/api/files/[id]/view/route.ts': [],
  'apps/web/src/app/api/files/[id]/download/route.ts': [],
  'apps/web/src/app/api/files/[id]/thumbnail/route.ts': [],
  'apps/web/src/app/api/agent-workspaces/[workspaceId]/preview/open/route.ts': [],
  'apps/web/src/app/api/drives/[driveId]/envs/[envId]/preview/open/route.ts': [],
  'apps/web/src/app/api/dev-preview/host/[kind]/[holderId]/[[...path]]/route.ts': [],
  'apps/web/src/lib/dev-preview/preview-runtime.ts': [],
  'apps/web/src/app/api/notifications/unsubscribe/[token]/route.ts': ['/unsubscribe', '/unsubscribe-success'],
  'apps/web/src/middleware.ts': ['/auth/signin?next=%2Fd'],
  // The desktop and iOS apps' own scheme (pagespace://)
  'apps/web/src/app/api/auth/_shared/buildHandoffBridgeHtml.ts': [],
};

describe('return addresses', () => {
  it('lists every file that gives one or follows one: add a new file with all its addresses', () => {
    expect(sources.filter(({ text }) => RETURNS.test(text)).map(({ file }) => file).sort()).toEqual(Object.keys(ADDRESSES).sort());
  });

  it.each(Object.entries(ADDRESSES).flatMap(([file, addresses]) => [...new Set(addresses)].map((address) => [address, file] as const)))(
    '%s stays in the browser (%s)',
    (address) => {
      expect(address).toMatch(/^\//);
      expect(claims(address)).toBe(false);
    },
  );

  it('has no Imago redirect that drops the marker keeping a sign-in in the browser', () => {
    // Calls, not imports: `redirect` arrives by several names and import shapes. One call a line.
    const calls = sources
      .filter(({ file }) => /^apps\/web\/src\/(app\/\(imago\)|imago)\//.test(file))
      .flatMap(({ file, text }) => text.split('\n')
        .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line) && /(?<![.\w])(nextRedirect|(permanentR|r)edirect)\(/.test(line) && !/function redirect\(/.test(line))
        .map((line) => ({ file, kept: line.includes('keepSignInMarker(') })));
    expect(calls.filter(({ kept }) => kept)).toHaveLength(4);
    // getViewer goes only to sign-in, which the app never claims; the other is redirect() itself.
    expect(calls.filter(({ kept }) => !kept).map(({ file }) => file).sort())
      .toEqual(['apps/web/src/imago/lib/auth/get-viewer.ts', 'apps/web/src/imago/routing/redirect.ts']);
  });
});
